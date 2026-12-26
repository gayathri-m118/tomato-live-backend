
import { Pool, QueryResultRow } from "pg";
import { config } from "../config";

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30000
});

export async function query<T extends QueryResultRow = any>(
  sql: string,
  params: unknown[] = []
) {
  return pool.query<T>(sql, params);
}
