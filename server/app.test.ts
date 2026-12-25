import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildApp } from "./app.ts";
import type { Db } from "./db.ts";
import { startLocalPostgres } from "./localPostgres.ts";

let db: Db, app: Awaited<ReturnType<typeof buildApp>>["app"], key: string;
beforeAll(async () => {
  db = await startLocalPostgres();
  ({ app } = await buildApp(db, { booksPerHour: 2 }));
  key = (await app.inject({ method: "POST", url: "/v1/books" })).json().key;
}, 30_000);
afterAll(async () => { await app.close(); await db.close(); });

const send = (url: string, body?: object, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, headers: { authorization: `Bearer ${key}`, "idempotency-key": randomUUID(), ...headers }, ...(body && { payload: body }) });

test("a whole payment over HTTP, and its repeat", async () => {
  const a = (await send("/v1/accounts", { name: "World", currency: "ZAR", mayGoNegative: true })).json();
  const b = (await send("/v1/accounts", { name: "Ann", currency: "ZAR" })).json();
  const body = { description: "Deposit", entries: [{ accountId: a.id, amount: -500 }, { accountId: b.id, amount: 500 }] };
  const same = { "idempotency-key": "deposit-0001" };
  const first = await send("/v1/transactions", body, same);
  const again = await send("/v1/transactions", body, same);
  expect([first.statusCode, again.statusCode, again.headers["idempotent-replayed"]]).toEqual([201, 200, "true"]);
  expect(again.body).toBe(first.body);
  const hold = (await send("/v1/holds", { from: b.id, to: a.id, amount: 200, description: "Order" })).json();
  expect((await send(`/v1/holds/${hold.id}/capture`)).json().status).toBe("captured");
  const check = await app.inject({ url: "/v1/check", headers: { authorization: `Bearer ${key}` } });
  expect(check.json()).toMatchObject({ ok: true, entries: 4 });
});

test("refuses bad requests with a clear code", async () => {
  const codeOf = async (r: ReturnType<typeof send>) => { const x = await r; return [x.statusCode, x.json().error.code]; };
  expect(await codeOf(send("/v1/accounts", { name: "x", currency: "ZAR" }, { authorization: "Bearer wrong" }))).toEqual([401, "unauthorized"]);
  expect(await codeOf(send("/v1/accounts", { name: "x", currency: "ZAR" }, { "idempotency-key": "short" }))).toEqual([400, "key_needed"]);
  expect(await codeOf(send("/v1/accounts", { name: "x", currency: "rand" }))).toEqual([400, "invalid_request"]);
  expect(await codeOf(send("/v1/transactions", { description: "x", entries: [{ accountId: randomUUID(), amount: 1.5 }, { accountId: randomUUID(), amount: -1.5 }] }))).toEqual([400, "invalid_request"]);
  expect(await codeOf(send("/v1/transactions/nope/reverse"))).toEqual([400, "invalid_request"]);
  expect(await codeOf(send("/v1/nothing"))).toEqual([404, "not_found"]);
});

test("limits how many books one visitor can open", async () => {
  expect((await app.inject({ method: "POST", url: "/v1/books" })).statusCode).toBe(201);
  const third = await app.inject({ method: "POST", url: "/v1/books" });
  expect([third.statusCode, third.json().error.code]).toEqual([429, "too_many_requests"]);
});
