import { redis, locationKey, riderMetaKey } from "../redis";
import { config } from "../config";
export async function saveLocation(riderId: string, lat: number, lng: number) {
  await redis.geoadd(locationKey, lng, lat, riderId);
  await redis.hset(riderMetaKey(riderId), { lat: String(lat), lng: String(lng), lastSeen: String(Date.now()) });
}
export async function nearestRiders(lat: number, lng: number, radiusKm = config.dispatchRadiusKm) {
  const ids = await redis.georadius(locationKey, lng, lat, radiusKm, "km", "WITHDIST", "ASC", "COUNT", 100);
  const results: Array<{id:string;distanceKm:number}> = [];
  for (const item of ids as unknown as Array<[string,string]>) {
    const meta = await redis.hgetall(riderMetaKey(item[0]));
    if (!meta.lastSeen || Date.now() - Number(meta.lastSeen) > config.locationStaleSeconds * 1000) continue;
    results.push({ id: item[0], distanceKm: Number(item[1]) });
  }
  return results;
}
export async function getRiderLocation(id: string) {
  const meta = await redis.hgetall(riderMetaKey(id));
  if (!meta.lat || Date.now() - Number(meta.lastSeen) > config.locationStaleSeconds * 1000) return null;
  return { lat: Number(meta.lat), lng: Number(meta.lng), last_seen: new Date(Number(meta.lastSeen)).toISOString() };
}