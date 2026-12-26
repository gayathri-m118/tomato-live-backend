import { app } from "./app";
import { config } from "./config";
import { redis } from "./redis";
import { pool } from "./db/pool";
import "./worker";
const server=app.listen(config.port,()=>console.log(`Tomato Live API listening on ${config.port}`));
async function shutdown(){server.close();await redis.quit();await pool.end();process.exit(0);}
process.on("SIGTERM",shutdown);process.on("SIGINT",shutdown);