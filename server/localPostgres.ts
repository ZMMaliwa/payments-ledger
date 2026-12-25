import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import EmbeddedPostgres from "embedded-postgres";
import { connectPostgres, type Db } from "./db.ts";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** npm may not have run the package's setup, which only links its libraries. */
function linkLibraries() {
  const platform = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  const entry = fileURLToPath(import.meta.resolve(`@embedded-postgres/${platform}`));
  const root = dirname(dirname(entry));
  spawnSync(process.execPath, [join(root, "scripts", "hydrate-symlinks.js")], { cwd: root });
}

/**
 * A real PostgreSQL server of our own, for the demo and the tests. Its data goes when it stops.
 * `durable` waits for the disk on every commit, as a real database must.
 */
export async function startLocalPostgres(poolSize = 20, { durable = false } = {}): Promise<Db> {
  linkLibraries();
  const dir = mkdtempSync(join(tmpdir(), "local-pg-"));
  const port = await freePort();
  const password = randomUUID();
  let log = "";
  const keep = (line: unknown) => { log = (log + String(line)).slice(-4_000); };
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"), user: "postgres", password, port, persistent: false, onLog: keep, onError: keep,
    // Sized for a very small machine.
    postgresFlags: ["shared_buffers=24MB", `max_connections=${poolSize + 10}`, `fsync=${durable ? "on" : "off"}`, "max_wal_size=64MB", "jit=off"].flatMap((f) => ["-c", f]),
  });
  try {
    await server.initialise();
    await server.start();
  } catch (error) {
    throw new Error(`The local PostgreSQL server didn't start.\n${log}`, { cause: error });
  }
  const db = await connectPostgres(`postgres://postgres:${password}@127.0.0.1:${port}/postgres`, poolSize);
  return {
    ...db,
    async close() {
      await db.close();
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
