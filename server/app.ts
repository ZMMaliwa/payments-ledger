import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import serveStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "./db.ts";
import { LedgerError } from "./errors.ts";
import { Ledger } from "./ledger.ts";

const uuid = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max);
const amount = z.number().int().min(1).max(1_000_000_000_000);
const newAccount = z.strictObject({ name: text(60), currency: z.string().regex(/^[A-Z]{3}$/), mayGoNegative: z.boolean().default(false) });
const newTransaction = z.strictObject({
  description: text(200),
  entries: z.array(z.strictObject({ accountId: uuid, amount: z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000).refine((n) => n !== 0) })).min(2).max(50),
});
const newHold = z
  .strictObject({ from: uuid, to: uuid, amount, description: text(200), seconds: z.number().int().min(1).max(604_800).default(600) })
  .refine((h) => h.from !== h.to, "from and to must be different accounts");
const captureBody = z.strictObject({ amount: amount.nullable().default(null) }).default({ amount: null });
const page = z.object({ before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) });
const idempotencyKey = z.string().min(8).max(100);

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  throw new LedgerError(400, "invalid_request", `${issue.path.join(".") || "request"}: ${issue.message}`);
}

/** `proxies` is how many of our own proxies sit in front. Only they are believed about a visitor's address. */
export async function buildApp(db: Db, options: { proxies?: number; booksPerHour?: number; requestsPerMinute?: number; log?: boolean } = {}) {
  const ledger = new Ledger(db);
  const app = Fastify({ bodyLimit: 32_768, trustProxy: (_address, hop) => hop <= (options.proxies ?? 0) - 1, logger: options.log ? { redact: ["req.headers.authorization"] } : false });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof LedgerError) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    const status = error.statusCode ?? 500;
    if (status < 500) return reply.code(status).send({ error: { code: status === 429 ? "too_many_requests" : "invalid_request", message: error.message } });
    request.log.error(error);
    return reply.code(500).send({ error: { code: "internal", message: "Something went wrong. It's safe to try again with the same key." } });
  });

  await app.register(helmet, { contentSecurityPolicy: { directives: { "style-src": ["'self'", "'unsafe-inline'"], "upgrade-insecure-requests": null } } });
  await app.register(rateLimit, { max: options.requestsPerMinute ?? 600, timeWindow: "1 minute" });

  const bookOf = async (request: FastifyRequest): Promise<string> => {
    const key = /^Bearer (\S{1,100})$/.exec(request.headers.authorization ?? "")?.[1];
    const book = key ? await ledger.bookForKey(key) : null;
    if (!book) throw new LedgerError(401, "unauthorized", "Send your book's key as a Bearer token.");
    return book;
  };
  const keyOf = (request: FastifyRequest) => {
    const key = idempotencyKey.safeParse(request.headers["idempotency-key"]);
    if (!key.success) throw new LedgerError(400, "key_needed", "Send an Idempotency-Key header of 8 to 100 characters, so a retry can't pay twice.");
    return key.data;
  };
  const idOf = (request: FastifyRequest) => parse(uuid, (request.params as { id: string }).id);
  const answer = (reply: FastifyReply, done: { result: unknown; repeated: boolean }) =>
    reply.code(done.repeated ? 200 : 201).header("Idempotent-Replayed", String(done.repeated)).send(done.result);

  app.get("/healthz", async () => {
    await db.query("SELECT 1");
    return { ok: true };
  });
  app.post("/v1/books", { config: { rateLimit: { max: options.booksPerHour ?? 20, timeWindow: "1 hour" } } }, async (_request, reply) =>
    reply.code(201).send(await ledger.createBook()));

  app.get("/v1/accounts", async (r) => ledger.accounts(await bookOf(r)));
  app.post("/v1/accounts", async (r, reply) => answer(reply, await ledger.createAccount(await bookOf(r), keyOf(r), parse(newAccount, r.body))));
  app.get("/v1/accounts/:id/entries", async (r) => {
    const { before, limit } = parse(page, r.query);
    return ledger.statement(await bookOf(r), idOf(r), before ?? null, limit);
  });
  app.post("/v1/transactions", async (r, reply) => answer(reply, await ledger.post(await bookOf(r), keyOf(r), parse(newTransaction, r.body))));
  app.post("/v1/transactions/:id/reverse", async (r, reply) => answer(reply, await ledger.reverse(await bookOf(r), keyOf(r), idOf(r))));
  app.get("/v1/holds", async (r) => ledger.holds(await bookOf(r)));
  app.post("/v1/holds", async (r, reply) => answer(reply, await ledger.hold(await bookOf(r), keyOf(r), parse(newHold, r.body))));
  app.post("/v1/holds/:id/capture", async (r, reply) =>
    answer(reply, await ledger.capture(await bookOf(r), keyOf(r), idOf(r), parse(captureBody, r.body ?? undefined).amount)));
  app.post("/v1/holds/:id/release", async (r, reply) => answer(reply, await ledger.release(await bookOf(r), keyOf(r), idOf(r))));
  app.get("/v1/check", async (r) => ledger.check(await bookOf(r)));

  const web = fileURLToPath(new URL("../client/dist", import.meta.url));
  if (existsSync(web)) await app.register(serveStatic, { root: web });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: "not_found", message: "There's nothing at this address." } }));

  return { app, ledger };
}
