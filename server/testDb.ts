import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { connectPostgres } from "./db.ts";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** A real PostgreSQL server, started for the tests and thrown away after. */
export async function startPostgres(poolSize = 20) {
  const dir = mkdtempSync(join(tmpdir(), "ledger-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"), user: "postgres", password: "test", port, persistent: false, onLog: () => {}, onError: () => {},
  });
  await server.initialise();
  await server.start();
  const db = await connectPostgres(`postgres://postgres:test@127.0.0.1:${port}/postgres`, poolSize);
  return {
    db,
    async stop() {
      await db.close();
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
