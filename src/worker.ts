import { Worker } from "bullmq";
import { redis } from "./redis";
import { dispatchOrder, expireOffer } from "./services/dispatch";
const worker=new Worker("dispatch",async job=>{
  if(job.name==="dispatch-order")await dispatchOrder(job.data.orderId);
  if(job.name==="expire-offer")await expireOffer(job.data.offerId);
},{connection:redis,concurrency:20});
worker.on("completed",job=>console.log("completed",job.name,job.id));
worker.on("failed",(job,err)=>console.error("failed",job?.id,err));
console.log("Dispatch worker started.");
