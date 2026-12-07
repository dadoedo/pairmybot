import postgres from "postgres";
import { connect, migrate } from "../src/db.js";
import { TEST_DATABASE_URL } from "./env.js";

/** Recreates the test database, so migrations always run from zero. */
export default async function setup() {
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!name.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a database ending in _test: it gets dropped");
  url.pathname = "/postgres";
  const admin = postgres(url.href, { max: 1, onnotice: () => {}, connect_timeout: 5 });
  try {
    await admin`drop database if exists ${admin(name)} with (force)`;
    await admin`create database ${admin(name)}`;
  } catch (err) {
    throw new Error("Cannot prepare the test database. Is Postgres running? Try: docker compose up -d --wait db", { cause: err });
  } finally {
    await admin.end();
  }
  const sql = connect(TEST_DATABASE_URL);
  await migrate(sql);
  await migrate(sql); // running again must be a no-op
  await sql.end();
}
