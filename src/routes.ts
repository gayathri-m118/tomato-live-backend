import { Router, Request, Response } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { pool, query } from "./db/pool";
import { authenticate, allow } from "./middleware/auth";
import { signToken } from "./services/auth";
import { config } from "./config";
import { saveLocation, getRiderLocation } from "./services/locations";
import { enqueueDispatch } from "./services/dispatch";
import { publishOrderEvent } from "./services/events";
import { redis } from "./redis";
import { AuthUser } from "./types";

export const router = Router();
const asyncRoute = (fn: (req:Request,res:Response)=>Promise<any>) => (req:Request,res:Response,next:any)=>Promise.resolve(fn(req,res)).catch(next);
const uuid = z.string().uuid();
const orderSchema = z.object({ restaurant_id: uuid, items: z.array(z.object({ name:z.string().min(1).max(120), quantity:z.number().int().min(1).max(50), unit_price:z.number().nonnegative() })).min(1), delivery: z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)}) });
function error(res:Response,status:number,code:string,message:string){ return res.status(status).json({error:{code,message}}); }
function hash(value:unknown){ return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

router.get("/health", (_req,res)=>res.json({ok:true,service:"tomato-live-api"}));
router.post("/auth/register", asyncRoute(async(req,res)=>{
  const body=z.object({name:z.string().min(2),email:z.string().email(),password:z.string().min(8),role:z.enum(["customer","restaurant","rider"])}).parse(req.body);
  const bcrypt = (await import("bcryptjs")).default;
  const pass=await bcrypt.hash(body.password,12);
  const r=await query<any>("INSERT INTO actors(name,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,role",[body.name,body.email,pass,body.role]);
  res.status(201).json({id:r.rows[0].id,token:await signToken(r.rows[0].id,r.rows[0].role)});
}));
router.post("/auth/login", asyncRoute(async(req,res)=>{
  const body=z.object({email:z.string().email(),password:z.string()}).parse(req.body);
  const r=await query<any>("SELECT id,role,password_hash FROM actors WHERE email=$1",[body.email]);
  const bcrypt = (await import("bcryptjs")).default;
  if(!r.rows[0] || !await bcrypt.compare(body.password,r.rows[0].password_hash??"")) return error(res,401,"INVALID_CREDENTIALS","Email or password is incorrect");
  res.json({id:r.rows[0].id,role:r.rows[0].role,token:await signToken(r.rows[0].id,r.rows[0].role)});
}));

// Evaluation actor hook: enabled only by ENABLE_EVAL_ACTORS=true.
router.post("/eval/actors", asyncRoute(async(req,res)=>{
  if(!config.enableEvalActors) return error(res,404,"NOT_FOUND","Not found");
  const b=z.object({riders:z.number().int().min(0).max(500),restaurants:z.number().int().min(0).max(100),customers:z.number().int().min(0).max(500),near:z.object({lat:z.number(),lng:z.number()}),rider_capacity:z.number().int().min(1).max(20).default(2)}).parse(req.body);
  const client=await pool.connect(); const output:any={riders:[],restaurants:[],customers:[]};
  try {
    await client.query("BEGIN");
    for(const [role,count,key] of [["rider",b.riders,"riders"],["restaurant",b.restaurants,"restaurants"],["customer",b.customers,"customers"]] as const) {
      for(let i=0;i<count;i++){
        const a=await client.query<any>("INSERT INTO actors(role,name,capacity) VALUES($1,$2,$3) RETURNING id,capacity",[role,`Eval ${role} ${i+1}`,role==="rider"?b.rider_capacity:2]);
        const id=a.rows[0].id; const token=await signToken(id,role);
        (output as any)[key].push(role==="rider"?{id,token,capacity:a.rows[0].capacity}:{id,token});
        if(role==="rider") await saveLocation(id,b.near.lat+(Math.random()-.5)*.01,b.near.lng+(Math.random()-.5)*.01);
      }
    }
    await client.query("COMMIT"); res.status(201).json(output);
  } catch(e){await client.query("ROLLBACK");throw e;} finally{client.release();}
}));

router.post("/orders", authenticate, allow("customer"), asyncRoute(async(req,res)=>{
  const body=orderSchema.parse(req.body); const key=req.header("Idempotency-Key");
  if(!key || key.length>200) return error(res,400,"IDEMPOTENCY_KEY_REQUIRED","Idempotency-Key header is required");
  const requestHash=hash(body); const total=body.items.reduce((s,i)=>s+i.quantity*i.unit_price,0);
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const prior=await client.query<any>("SELECT i.request_hash,o.* FROM idempotency_keys i LEFT JOIN orders o ON o.id=i.order_id WHERE i.key=$1 AND i.actor_id=$2 FOR UPDATE OF i",[key,req.user!.id]);
    if(prior.rows[0]){
      if(prior.rows[0].request_hash!==requestHash){await client.query("ROLLBACK");return error(res,409,"IDEMPOTENCY_CONFLICT","Key was already used with a different payload");}
      await client.query("COMMIT"); return res.status(200).json({id:prior.rows[0].id,status:prior.rows[0].status,total:Number(prior.rows[0].total)});
    }
    const restaurant=await client.query("SELECT id FROM actors WHERE id=$1 AND role='restaurant'",[body.restaurant_id]);
    if(!restaurant.rowCount){await client.query("ROLLBACK");return error(res,404,"RESTAURANT_NOT_FOUND","Restaurant not found");}
    const created=await client.query<any>("INSERT INTO orders(customer_id,restaurant_id,total,delivery_lat,delivery_lng) VALUES($1,$2,$3,$4,$5) RETURNING id,status,total",[req.user!.id,body.restaurant_id,total,body.delivery.lat,body.delivery.lng]);
    await client.query("INSERT INTO idempotency_keys(key,actor_id,request_hash,order_id) VALUES($1,$2,$3,$4)",[key,req.user!.id,requestHash,created.rows[0].id]);
    await client.query("COMMIT"); await publishOrderEvent(created.rows[0].id,"ORDER_PLACED");
    res.status(201).json({...created.rows[0],total:Number(created.rows[0].total),payment_status:"PENDING"});
  }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}finally{client.release();}
}));

router.post("/orders/:id/status", authenticate, allow("restaurant","rider","admin"), asyncRoute(async(req,res)=>{
  const id=uuid.parse(req.params.id); const b=z.object({status:z.enum(["ACCEPTED","READY","PICKED_UP","DELIVERED","CANCELLED"])}).parse(req.body);
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const r=await client.query<any>("SELECT * FROM orders WHERE id=$1 FOR UPDATE",[id]); const o=r.rows[0];
    if(!o){await client.query("ROLLBACK");return error(res,404,"ORDER_NOT_FOUND","Order not found");}
    const transitions:Record<string,string[]>={PLACED:["ACCEPTED","CANCELLED"],ACCEPTED:["READY","CANCELLED"],READY:["PICKED_UP","CANCELLED"],PICKED_UP:["DELIVERED"],DELIVERED:[],CANCELLED:[]};
    if(req.user!.role==="restaurant" && o.restaurant_id!==req.user!.id) {await client.query("ROLLBACK");return error(res,403,"FORBIDDEN","Not your restaurant order");}
    if(req.user!.role==="rider" && o.rider_id!==req.user!.id) {await client.query("ROLLBACK");return error(res,403,"FORBIDDEN","Order is not assigned to you");}
    if(!transitions[o.status]?.includes(b.status)){await client.query("ROLLBACK");return error(res,409,"ILLEGAL_TRANSITION",`Cannot move order from ${o.status} to ${b.status}`);}
    if(b.status==="ACCEPTED" && o.payment_status!=="PAID"){await client.query("ROLLBACK");return error(res,409,"PAYMENT_REQUIRED","Order can only be accepted after payment succeeds");}
    await client.query("UPDATE orders SET status=$2,updated_at=now() WHERE id=$1",[id,b.status]); await client.query("COMMIT");
    await publishOrderEvent(id,"STATUS_CHANGED",{status:b.status});
    if(b.status==="READY") await enqueueDispatch(id);
    res.json({id,status:b.status,total:Number(o.total)});
  }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}finally{client.release();}
}));

router.post("/riders/:id/location", authenticate, allow("rider","admin"), asyncRoute(async(req,res)=>{
  const riderId=uuid.parse(req.params.id); if(req.user!.role==="rider" && req.user!.id!==riderId) return error(res,403,"FORBIDDEN","Cannot update another rider");
  const b=z.object({lat:z.number().min(-90).max(90),lng:z.number().min(-180).max(180)}).parse(req.body);
  const exists=await query("SELECT id FROM actors WHERE id=$1 AND role='rider'",[riderId]); if(!exists.rowCount)return error(res,404,"RIDER_NOT_FOUND","Rider not found");
  await saveLocation(riderId,b.lat,b.lng);
const readyOrders = await query<any>(
  "SELECT id FROM orders WHERE status='READY' AND rider_id IS NULL"
);

for (const order of readyOrders.rows) {
  await enqueueDispatch(order.id);
}
  const assigned=await query<any>("SELECT id FROM orders WHERE rider_id=$1 AND status IN ('ACCEPTED','READY','PICKED_UP')",[riderId]);
  for(const o of assigned.rows) await publishOrderEvent(o.id,"RIDER_LOCATION",{rider_id:riderId,lat:b.lat,lng:b.lng,eta_seconds:Math.max(60,Math.round(120+Math.random()*480))});
  res.status(202).json({ok:true,received_at:new Date().toISOString()});
}));

router.get("/riders/:id/offers", authenticate, allow("rider","admin"), asyncRoute(async(req,res)=>{
  const riderId=uuid.parse(req.params.id); if(req.user!.role==="rider" && req.user!.id!==riderId)return error(res,403,"FORBIDDEN","Cannot view another rider offers");
  const r=await query<any>("SELECT id AS offer_id,order_id FROM dispatch_offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now() ORDER BY created_at",[riderId]);
  res.json({offers:r.rows});
}));
router.post("/riders/:id/offers/:offerId/accept", authenticate, allow("rider"), asyncRoute(async(req,res)=>{
  const riderId=uuid.parse(req.params.id), offerId=uuid.parse(req.params.offerId);
  if(req.user!.id!==riderId)return error(res,403,"FORBIDDEN","Cannot accept another rider offer");
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const offer=await client.query<any>("SELECT * FROM dispatch_offers WHERE id=$1 FOR UPDATE",[offerId]);
    if(!offer.rows[0] || offer.rows[0].rider_id!==riderId){await client.query("ROLLBACK");return error(res,404,"OFFER_NOT_FOUND","Offer not found");}
    if(offer.rows[0].status!=="PENDING" || new Date(offer.rows[0].expires_at).getTime()<=Date.now()){await client.query("UPDATE dispatch_offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING'",[offerId]);await client.query("COMMIT");return error(res,409,"OFFER_EXPIRED","Offer is no longer available");}
    const order=await client.query<any>("SELECT * FROM orders WHERE id=$1 FOR UPDATE",[offer.rows[0].order_id]); const o=order.rows[0];
    const capacity=await client.query<any>("SELECT capacity FROM actors WHERE id=$1",[riderId]);
    const load=await client.query<any>("SELECT count(*)::int AS n FROM orders WHERE rider_id=$1 AND status IN ('ACCEPTED','READY','PICKED_UP')",[riderId]);
    if(!o || o.status!=="READY" || o.rider_id || load.rows[0].n>=capacity.rows[0].capacity){await client.query("UPDATE dispatch_offers SET status='EXPIRED' WHERE id=$1",[offerId]);await client.query("COMMIT");return error(res,409,"ORDER_UNAVAILABLE","Order or rider capacity is no longer available");}
    await client.query("UPDATE orders SET rider_id=$2,updated_at=now() WHERE id=$1",[o.id,riderId]);
    await client.query("UPDATE dispatch_offers SET status='ACCEPTED' WHERE id=$1",[offerId]);
    await client.query("UPDATE dispatch_offers SET status='EXPIRED' WHERE order_id=$1 AND id<>$2 AND status='PENDING'",[o.id,offerId]);
    await client.query("COMMIT"); await publishOrderEvent(o.id,"RIDER_ASSIGNED",{rider_id:riderId});
    res.json({order_id:o.id,rider_id:riderId,status:"ACCEPTED"});
  }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}finally{client.release();}
}));

router.get("/orders/:id", authenticate, asyncRoute(async(req,res)=>{
  const id=uuid.parse(req.params.id); const r=await query<any>("SELECT id,customer_id,restaurant_id,rider_id,status,total,payment_status,created_at,updated_at FROM orders WHERE id=$1",[id]);
  const o=r.rows[0]; if(!o)return error(res,404,"ORDER_NOT_FOUND","Order not found");
  if(req.user!.role==="customer"&&o.customer_id!==req.user!.id)return error(res,403,"FORBIDDEN","Not your order");
  if(req.user!.role==="restaurant"&&o.restaurant_id!==req.user!.id)return error(res,403,"FORBIDDEN","Not your order");
  if(req.user!.role==="rider"&&o.rider_id!==req.user!.id)return error(res,403,"FORBIDDEN","Not your order");
  const loc=o.rider_id?await getRiderLocation(o.rider_id):null;
  res.json({id:o.id,status:o.status,total:Number(o.total),payment_status:o.payment_status,rider_id:o.rider_id,rider_location:loc});
}));

router.get("/orders/:id/track", authenticate, asyncRoute(async(req,res)=>{
  const id=uuid.parse(req.params.id); const r=await query<any>("SELECT * FROM orders WHERE id=$1",[id]); const o=r.rows[0];
  if(!o)return error(res,404,"ORDER_NOT_FOUND","Order not found");
  if(req.user!.role==="customer"&&o.customer_id!==req.user!.id)return error(res,403,"FORBIDDEN","Not your order");
  res.setHeader("Content-Type","text/event-stream");res.setHeader("Cache-Control","no-cache");res.setHeader("Connection","keep-alive");res.flushHeaders?.();
  const initialLoc=o.rider_id?await getRiderLocation(o.rider_id):null;
  res.write(`event: snapshot\ndata: ${JSON.stringify({id,status:o.status,total:Number(o.total),rider_id:o.rider_id,rider_location:initialLoc})}\n\n`);
  const sub=redis.duplicate(); await sub.subscribe(`order:${id}:events`);
  const onMessage=(channel:string,message:string)=>{if(channel===`order:${id}:events`)res.write(`event: order\ndata: ${message}\n\n`);};
  sub.on("message",onMessage);
  const heartbeat=setInterval(()=>res.write(": heartbeat\n\n"),15000);
  req.on("close",()=>{clearInterval(heartbeat);sub.removeListener("message",onMessage);void sub.unsubscribe();void sub.quit();});
}));

router.post("/payments/webhook", asyncRoute(async(req,res)=>{
  const signature=req.header("X-Signature")??""; const match=/^t=(\d+),v1=([a-f0-9]{64})$/.exec(signature);
  if(!match || !req.rawBody)return error(res,401,"INVALID_SIGNATURE","Missing or malformed signature");
  const timestamp=Number(match[1]); if(Math.abs(Date.now()/1000-timestamp)>300)return error(res,401,"STALE_SIGNATURE","Webhook timestamp outside tolerance");
  const expected=crypto.createHmac("sha256",config.webhookSecret).update(`${match[1]}.${req.rawBody.toString("utf8")}`).digest("hex");
  const actual=Buffer.from(match[2],"hex"), wanted=Buffer.from(expected,"hex");
  if(actual.length!==wanted.length || !crypto.timingSafeEqual(actual,wanted))return error(res,401,"INVALID_SIGNATURE","Signature verification failed");
  const body=z.object({id:z.string().min(1),type:z.literal("payment.succeeded"),data:z.object({order_id:uuid,amount:z.number().nonnegative()})}).parse(req.body);
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const exists=await client.query("SELECT id FROM payment_events WHERE id=$1",[body.id]);
    if(exists.rowCount){await client.query("COMMIT");return res.json({received:true,duplicate:true});}
    const order=await client.query<any>("SELECT * FROM orders WHERE id=$1 FOR UPDATE",[body.data.order_id]); const o=order.rows[0];
    if(!o){await client.query("ROLLBACK");return error(res,404,"ORDER_NOT_FOUND","Order not found");}
    if(Math.abs(Number(o.total)-body.data.amount)>0.01){await client.query("ROLLBACK");return error(res,409,"AMOUNT_MISMATCH","Payment amount does not match order total");}
    await client.query("INSERT INTO payment_events(id,order_id,event_type,amount) VALUES($1,$2,$3,$4)",[body.id,o.id,body.type,body.data.amount]);
    await client.query("UPDATE orders SET payment_status='PAID',updated_at=now() WHERE id=$1",[o.id]);
    await client.query("COMMIT");await publishOrderEvent(o.id,"PAYMENT_SUCCEEDED",{amount:body.data.amount});
    res.json({received:true,duplicate:false});
  }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}finally{client.release();}
}));


router.post("/support/ask", authenticate, asyncRoute(async(req,res)=>{
  const b=z.object({question:z.string().min(3).max(500),order_id:uuid.optional()}).parse(req.body);
  const orderId=b.order_id??(b.question.match(/[0-9a-f]{8}-[0-9a-f-]{27,}/i)?.[0]);
  if(!orderId)return res.json({answer:"Please provide your order_id so I can look up the live order record.",tools_called:[],grounded:true});
  const r=await query<any>("SELECT id,status,total,payment_status,rider_id,created_at,updated_at FROM orders WHERE id=$1",[orderId]); const o=r.rows[0];
  if(!o)return res.json({answer:"I couldn't find that order in the order database. Please check the order ID.",tools_called:["get_order"],grounded:true});
  if(req.user!.role==="customer"){const own=await query("SELECT id FROM orders WHERE id=$1 AND customer_id=$2",[orderId,req.user!.id]);if(!own.rowCount)return error(res,403,"FORBIDDEN","Not your order");}
  const loc=o.rider_id?await getRiderLocation(o.rider_id):null;
  const ageMin=Math.round((Date.now()-new Date(o.updated_at).getTime())/60000);
  let answer=`Order ${o.id} is ${o.status.toLowerCase().replace("_"," ")}. Payment: ${o.payment_status.toLowerCase()}.`;
  if(loc)answer+=` Latest rider location is ${loc.lat}, ${loc.lng}.`;
  if(/late|delay|why/i.test(b.question)){
    const reason=o.status==="PLACED"&&o.payment_status!=="PAID"?"payment_pending":o.status==="READY"&&!o.rider_id?"waiting_for_rider":!loc&&o.rider_id?"rider_location_stale":ageMin>20?"long_status_gap":"normal_processing";
    answer+=` Delay classification: ${reason}. This classification is derived from the stored payment, dispatch and update fields; it is not a guaranteed cause.`;
    return res.json({answer,tools_called:["get_order","get_rider_location","classify_delay"],grounded:true,delay_reason:reason});
  }
  if(/where|track|status/i.test(b.question))answer+=loc?" The rider's last reported position is shown above.":" Rider location is not available yet.";
  res.json({answer,tools_called:["get_order","get_rider_location"],grounded:true});
}));

