import { query } from "./src/db/pool";

async function main() {
  const result = await query(
    "SELECT id, order_id, rider_id, status, expires_at, created_at FROM dispatch_offers WHERE order_id = $1 ORDER BY created_at DESC",
    ["df860cb5-2212-4d34-91ef-836a5b96611d"]
  );
  console.log(result.rows);
  process.exit(0);
}

main().catch(console.error);
