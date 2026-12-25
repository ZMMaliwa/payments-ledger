import { readFileSync } from "node:fs";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import pg from "pg";

export interface Queries {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queries {
  /** Runs `work` in one transaction: all of it is saved, or none. */
  transaction<T>(work: (q: Queries) => Promise<T>, isolation?: "READ COMMITTED" | "REPEATABLE READ"): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const INT8 = 20;

/** Money is bigint in the database. Refuse a value JavaScript would silently round. */
function toNumber(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error("A number from the database is too large to be exact");
  return value;
}

/** A PostgreSQL server, for real use. */
export async function connectPostgres(url: string, poolSize = 10): Promise<Db> {
  const pool = new pg.Pool({
    connectionString: url,
    max: poolSize,
    types: { getTypeParser: ((oid: number, format?: "text") => (oid === INT8 ? toNumber : pg.types.getTypeParser(oid, format))) as typeof pg.types.getTypeParser },
    // A stuck query or a forgotten lock must not hold up everyone else for good.
    statement_timeout: 10_000,
    lock_timeout: 5_000,
    idle_in_transaction_session_timeout: 10_000,
  });
  pool.on("error", (error) => console.error("Idle database connection failed:", error.message));

  const wrap = (runner: pg.Pool | pg.PoolClient): Queries => ({
    query: async <T>(sql: string, params?: unknown[]) => (await runner.query(sql, params)).rows as T[],
  });

  // Two servers starting together must not both create the tables.
  const setup = await pool.connect();
  try {
    await setup.query("SELECT pg_advisory_lock(7206001)");
    await setup.query(SCHEMA);
  } finally {
    // Closing the connection gives the lock back, even after an error.
    setup.release(true);
  }

  return {
    ...wrap(pool),
    async transaction(work, isolation = "READ COMMITTED") {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        const result = await work(wrap(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => { broken = true; });
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

/** PostgreSQL inside this process, for the demo. It has one connection, so transactions take turns. */
export async function openEmbedded(): Promise<Db> {
  const lite = new PGlite({ parsers: { [INT8]: toNumber } });
  await lite.exec(SCHEMA);
  const wrap = (runner: PGlite | Transaction): Queries => ({
    query: async <T>(sql: string, params?: unknown[]) => (await runner.query<T>(sql, params)).rows,
  });
  return {
    ...wrap(lite),
    transaction: (work, isolation = "READ COMMITTED") =>
      lite.transaction(async (tx) => {
        await tx.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}`);
        return work(wrap(tx));
      }),
    close: () => lite.close(),
  };
}
