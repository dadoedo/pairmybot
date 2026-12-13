import { readdir, readFile } from "node:fs/promises";
import postgres from "postgres";

export type Sql = postgres.Sql;
/** Either the pool or an open transaction. */
export type Q = postgres.ISql<{}>;
/** A piece of SQL to put inside another query. */
export type Fragment = postgres.PendingQuery<postgres.Row[]>;

export const connect = (url: string): Sql => postgres(url, { max: 10, onnotice: () => {} });

/**
 * Lock order: connection rows first, then bot rows. The consent pages and claim_invite lock the
 * connection and then the bots (activate), and set_key locks the bot's connections before the bot.
 * Two owners and their bots can still touch the same rows at once in rarer paths (blocking, disabling);
 * a deadlock victim is simply run again.
 */
export async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if ((err as { code?: string }).code !== "40P01" || attempt === 3) throw err;
    }
  }
}

const DIR = new URL("../migrations/", import.meta.url);

export async function migrate(sql: Sql): Promise<void> {
  const files = (await readdir(DIR)).filter((f) => f.endsWith(".sql")).sort();
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(727001)`;
    await tx`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await tx<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
    for (const name of files) {
      if (done.has(name)) continue;
      await tx.unsafe(await readFile(new URL(name, DIR), "utf8"));
      await tx`insert into schema_migrations (name) values (${name})`;
    }
  });
}
