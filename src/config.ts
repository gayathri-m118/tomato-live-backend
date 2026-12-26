import "dotenv/config";
export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_live",
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  jwtSecret: process.env.JWT_SECRET ?? "local-dev-secret-change-this",
  webhookSecret: process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test",
  enableEvalActors: process.env.ENABLE_EVAL_ACTORS === "true",
  offerTtlSeconds: Number(process.env.OFFER_TTL_SECONDS ?? 30),
  dispatchRadiusKm: Number(process.env.DISPATCH_RADIUS_KM ?? 5),
  locationStaleSeconds: Number(process.env.LOCATION_STALE_SECONDS ?? 60),
  corsOrigin: process.env.CORS_ORIGIN ?? "*"
};