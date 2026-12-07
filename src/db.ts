import { readdir, readFile } from "node:fs/promises";
import postgres from "postgres";

export type Sql = postgres.Sql;
/** Either the pool or an open transaction. */
export type Q = postgres.ISql<{}>;

export const connect = (url: string): Sql => postgres(url, { max: 10, onnotice: () => {} });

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
