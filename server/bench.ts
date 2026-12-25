// Payments per second against a real PostgreSQL server on this machine: npm run bench
import { randomUUID } from "node:crypto";
import { Ledger } from "./ledger.ts";
import { startLocalPostgres } from "./localPostgres.ts";

const SECONDS = 8, WORKERS = 16;
const db = await startLocalPostgres(WORKERS, { durable: true });
const ledger = new Ledger(db);

async function measure(label: string, accountCount: number) {
  const book = (await ledger.createBook()).id;
  const ids: string[] = [];
  for (let i = 0; i < accountCount; i++) ids.push((await ledger.createAccount(book, randomUUID(), { name: `A${i}`, currency: "ZAR", mayGoNegative: true })).result.id);
  const times: number[] = [];
  const end = performance.now() + SECONDS * 1000;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (performance.now() < end) {
      const from = Math.floor(Math.random() * accountCount);
      const to = (from + 1 + Math.floor(Math.random() * (accountCount - 1))) % accountCount;
      const start = performance.now();
      await ledger.post(book, randomUUID(), { description: "Bench", entries: [{ accountId: ids[from]!, amount: -1 }, { accountId: ids[to]!, amount: 1 }] });
      times.push(performance.now() - start);
    }
  }));
  times.sort((a, b) => a - b);
  const at = (p: number) => times[Math.floor(times.length * p)]!.toFixed(1);
  console.log(`${label}: ${Math.round(times.length / SECONDS)} payments/s, half within ${at(0.5)} ms, 99% within ${at(0.99)} ms, books balance: ${(await ledger.check(book)).ok}`);
}
try {
  await measure("1000 accounts", 1000);
  await measure("2 accounts (everyone waits for the same locks)", 2);
} finally {
  await db.close();
}
