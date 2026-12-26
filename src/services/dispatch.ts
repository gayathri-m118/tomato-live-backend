import { query, pool } from "../db/pool";
import { nearestRiders } from "./locations";
import { config } from "../config";
import { publishOrderEvent } from "./events";
import { dispatchQueue } from "../redis";

export async function enqueueDispatch(orderId: string) {
  await dispatchQueue.add("dispatch-order", { orderId }, { jobId: `dispatch-${orderId}`, removeOnComplete: true, attempts: 5, backoff: { type: "exponential", delay: 1000 } });
}
export async function dispatchOrder(orderId: string) {
  const orderResult = await query<any>("SELECT * FROM orders WHERE id=$1", [orderId]);
  const order = orderResult.rows[0];
  if (!order || order.status !== "READY" || order.rider_id) return;
  const candidates = await nearestRiders(order.delivery_lat, order.delivery_lng);
  for (const candidate of candidates) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query<any>("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [orderId]);
      const current = locked.rows[0];
      if (!current || current.status !== "READY" || current.rider_id) { await client.query("ROLLBACK"); return; }
      const rider = await client.query<any>("SELECT id,capacity FROM actors WHERE id=$1 AND role='rider'", [candidate.id]);
      if (!rider.rows[0]) { await client.query("ROLLBACK"); continue; }
      const active = await client.query<{count:string}>(
        "SELECT count(*)::text AS count FROM orders WHERE rider_id=$1 AND status IN ('ACCEPTED','READY','PICKED_UP')", [candidate.id]);
      const pending = await client.query<{count:string}>(
        "SELECT count(*)::text AS count FROM dispatch_offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now()", [candidate.id]);
      if (Number(active.rows[0].count) + Number(pending.rows[0].count) >= rider.rows[0].capacity) { await client.query("ROLLBACK"); continue; }
      const existing = await client.query("SELECT id FROM dispatch_offers WHERE order_id=$1 AND rider_id=$2 AND status='PENDING' AND expires_at>now()", [orderId,candidate.id]);
      if (existing.rowCount) { await client.query("COMMIT"); return; }
      const offer = await client.query<any>(
  `INSERT INTO dispatch_offers(order_id,rider_id,expires_at,status)
   VALUES($1,$2,now()+($3||' seconds')::interval,'PENDING')
   ON CONFLICT (order_id,rider_id)
   DO UPDATE SET
     expires_at = EXCLUDED.expires_at,
     status = 'PENDING'
   WHERE dispatch_offers.status IN ('EXPIRED','REJECTED')
   RETURNING id`,
  [orderId,candidate.id,String(config.offerTtlSeconds)]
);

if (!offer.rows[0]) {
  await client.query("ROLLBACK");
  continue;
}
      
      await client.query("COMMIT");
      await publishOrderEvent(orderId, "RIDER_OFFERED", { rider_id: candidate.id, offer_id: offer.rows[0].id, expires_in_seconds: config.offerTtlSeconds });
      await dispatchQueue.add("expire-offer", { orderId, offerId: offer.rows[0].id }, { delay: config.offerTtlSeconds*1000, jobId: `expire-${offer.rows[0].id}`, removeOnComplete: true });
      return;
    } catch (e) { await client.query("ROLLBACK").catch(()=>{}); throw e; }
    finally { client.release(); }
  }
  await publishOrderEvent(orderId, "NO_RIDER_AVAILABLE", { radius_km: config.dispatchRadiusKm });
}
export async function expireOffer(offerId: string) {
  const r = await query<any>("UPDATE dispatch_offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' AND expires_at<=now() RETURNING order_id", [offerId]);
  if (r.rows[0]) await enqueueDispatch(r.rows[0].order_id);
}