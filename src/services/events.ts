import { query } from "../db/pool";
import { redis } from "../redis";
export async function publishOrderEvent(orderId: string, type: string, payload: Record<string, unknown> = {}) {
  const event = { order_id: orderId, type, ...payload, at: new Date().toISOString() };
  await query("INSERT INTO order_events(order_id,event_type,payload) VALUES($1,$2,$3)", [orderId, type, JSON.stringify(event)]);
  await redis.publish(`order:${orderId}:events`, JSON.stringify(event));
}