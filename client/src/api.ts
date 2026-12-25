import type { Account, Hold, Transaction } from "../../server/ledger.ts";
export type { Account, Hold };
export interface Entry { id: number; transactionId: string; amount: number; balanceAfter: number; description: string; reverses: string | null; reversed: boolean; createdAt: string }
export interface Check { ok: boolean; accounts: number; entries: number; totals: { currency: string; total: number }[]; wrong: { name: string }[] }

export class ApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const STORED = "payments-ledger-book";
let key = "";

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, idempotencyKey: string = crypto.randomUUID()): Promise<{ data: T; repeated: boolean }> {
  let response: Response;
  try {
    response = await fetch(`/v1${path}`, {
      method,
      headers: {
        ...(key && { authorization: `Bearer ${key}` }),
        ...(method === "POST" && { "idempotency-key": idempotencyKey }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch { throw new ApiError("offline", "Can't reach the server. Check your connection and try again."); }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.error?.code ?? "unknown", data?.error?.message ?? "Something went wrong. Try again.");
  return { data, repeated: response.headers.get("idempotent-replayed") === "true" };
}

export const pay = (from: string, to: string, amount: number, description: string, idempotencyKey?: string) =>
  call<Transaction>("POST", "/transactions", { description, entries: [{ accountId: from, amount: -amount }, { accountId: to, amount }] }, idempotencyKey);
export const hold = (from: string, to: string, amount: number, description: string) => call<Hold>("POST", "/holds", { from, to, amount, description });
export const settle = (id: string, how: "capture" | "release") => call<Hold>("POST", `/holds/${id}/${how}`);
export const reverse = (id: string) => call<Transaction>("POST", `/transactions/${id}/reverse`);
export const check = async () => (await call<Check>("GET", "/check")).data;
export const accounts = async () => (await call<Account[]>("GET", "/accounts")).data;
export const holds = async () => (await call<Hold[]>("GET", "/holds")).data;
export const entries = async (id: string, before?: number) =>
  (await call<{ entries: Entry[]; next: number | null }>("GET", `/accounts/${id}/entries?limit=12${before ? `&before=${before}` : ""}`)).data;

async function newBook() {
  key = "";
  key = (await call<{ key: string }>("POST", "/books")).data.key;
  const open = async (name: string, mayGoNegative = false) => (await call<Account>("POST", "/accounts", { name, currency: "ZAR", mayGoNegative })).data;
  const bank = await open("Bank", true);
  const thandi = await open("Thandi");
  const sipho = await open("Sipho");
  await open("Corner Shop");
  await pay(bank.id, thandi.id, 150_000, "Opening deposit");
  await pay(bank.id, sipho.id, 80_000, "Opening deposit");
  localStorage.setItem(STORED, key);
}

let starting: Promise<void> | null = null;
/** Opens this browser's book, or makes one. The demo server forgets books when it restarts. */
export const start = () => (starting ??= (async () => {
  key = localStorage.getItem(STORED) ?? "";
  if (key) {
    try { await accounts(); return; }
    catch (error) { if (!(error instanceof ApiError && error.code === "unauthorized")) throw error; }
  }
  await newBook();
})().catch((error) => { starting = null; throw error; }));
export const startAgain = () => (starting = newBook());
