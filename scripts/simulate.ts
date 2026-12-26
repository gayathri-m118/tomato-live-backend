
import "dotenv/config";
import { randomUUID } from "node:crypto";

async function main() {
  const base = process.env.API_URL ?? "http://localhost:4000";

  const login = await fetch(`${base}/api/eval/actors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      riders: 100,
      restaurants: 1,
      customers: 200,
      near: { lat: 13.0827, lng: 80.2707 },
      rider_capacity: 2
    })
  });

  if (!login.ok) {
    throw new Error(
      `Eval actors failed: ${login.status} ${await login.text()}`
    );
    
  }

  const actors: any = await login.json();
  const restaurant = actors.restaurants[0];
  const customers = actors.customers;
  const riders = actors.riders;

  console.log(`Created ${riders.length} riders and ${customers.length} customers.`);

  riders.forEach((r: any, i: number) => {
    let step = 0;

    setInterval(async () => {
      step++;

      await fetch(`${base}/api/riders/${r.id}/location`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${r.token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          lat: 13.0827 + Math.sin(step / 10 + i) * 0.01,
          lng: 80.2707 + Math.cos(step / 10 + i) * 0.01
        })
      }).catch(console.error);
    }, 5000);
  });

  const started = Date.now();

  const results = await Promise.all(
    customers.map(async (c: any) => {
      const order = await fetch(`${base}/api/orders`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${c.token}`,
          "content-type": "application/json",
          "Idempotency-Key": randomUUID()
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [
            { name: "Tomato meal", quantity: 1, unit_price: 120 }
          ],
          delivery: {
            lat: 13.0827 + Math.random() * 0.02,
            lng: 80.2707 + Math.random() * 0.02
          }
        })
      });

      return {
        status: order.status,
        body: await order.json()
      };
    })
  );

  console.log({
    totalOrders: results.length,
    created: results.filter(x => x.status === 201).length,
    elapsedMs: Date.now() - started
  });

  console.log("Simulator running. Rider location pings continue every 5 seconds.");
}

main().catch(console.error);
