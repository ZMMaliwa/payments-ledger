import { connectPostgres } from "./db.ts";
import { buildApp } from "./app.ts";

const url = process.env.DATABASE_URL;
if (!url) console.warn("No DATABASE_URL: starting a temporary PostgreSQL server. Everything is lost when this stops.");
const db = url ? await connectPostgres(url) : await (await import("./localPostgres.ts")).startLocalPostgres(8);
const { app, ledger } = await buildApp(db, { proxies: Number(process.env.PROXIES ?? 0), log: true });

const sweep = setInterval(() => void ledger.expireHolds().catch((error) => app.log.error(error, "Couldn't expire holds")), 5_000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    clearInterval(sweep);
    await app.close(); // lets requests in progress finish
    await db.close();
  });
}
await app.listen({ port: Number(process.env.PORT ?? 8120), host: process.env.HOST ?? "127.0.0.1" });
