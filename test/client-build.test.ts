import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { buildClient, ENTRY, NOBLE_IMPORT, OUTFILE } from "../scripts/build-client.js";

const root = new URL("../", import.meta.url);
const run = promisify(execFile);

test("the served helper is exactly a fresh build of its source (no drift, deterministic)", async () => {
  const [committed, fresh, again] = [await readFile(new URL(OUTFILE, root), "utf8"), await buildClient(), await buildClient()];
  expect(fresh).toBe(again);
  // If this fails: npm run build:client && npm run pin-docs, then commit.
  expect(committed === fresh, `${OUTFILE} differs from a fresh build of ${ENTRY}`).toBe(true);
  // The source is kept byte for byte: everything but the hashbang and the noble import is in the bundle, in order.
  const source = await readFile(new URL(ENTRY, root), "utf8");
  const [before, after] = source.split(NOBLE_IMPORT) as [string, string];
  const [at1, at2] = [committed.indexOf(before.slice(before.indexOf("\n") + 1)), committed.indexOf(after)];
  expect(at1).toBeGreaterThan(0);
  expect(at2).toBeGreaterThan(at1);
  expect(committed.startsWith("#!/usr/bin/env node\n/*!\n * GENERATED FILE")).toBe(true);
  expect(committed).toContain("Copyright (c) 2024 Paul Miller");
});

/** Extra Node.js binaries to run the smoke test with, for example from nvm: PAIRMYBOT_EXTRA_NODES=/path/node18:/path/node20 */
const nodes = [process.execPath, ...(process.env.PAIRMYBOT_EXTRA_NODES ?? "").split(":").filter(Boolean)];

test.each(nodes)("standalone: the served helper runs from an empty folder without node_modules under plain node (%s)", { timeout: 60_000 }, async (node) => {
  const { stdout } = await run(node, [fileURLToPath(new URL("standalone-smoke.mjs", import.meta.url)), fileURLToPath(new URL(OUTFILE, root))]);
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ ok: true });
});
