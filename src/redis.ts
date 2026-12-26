import Redis from "ioredis";
import { Queue } from "bullmq";
import { config } from "./config";
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
export const dispatchQueue = new Queue("dispatch", { connection: redis });
export const locationKey = "riders:geo";
export const riderMetaKey = (id: string) => `rider:${id}:meta`;