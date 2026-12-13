// Pins the helper's SHA-256 in the v1 agent docs, copies agent/v1.md to agent.md and rewrites
// docs-site/v1.sha256. Run it after changing the helper or the v1 docs, but only before they are
// published: once bots have saved the skill, publish a v2 instead (see README, "Agent docs").
// Usage: npm run pin-docs
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { DOCS_DIR } from "../src/docs.js";

const path = (f: string) => new URL(f, DOCS_DIR);
const sha256 = async (f: string) => createHash("sha256").update(await readFile(path(f))).digest("hex");

const helper = await sha256("agent/v1/pairmybot.mjs");
for (const file of ["agent/v1.md", "agent/v1/skill.md"]) {
  // The helper hash is the only 64-digit hex string in these files.
  await writeFile(path(file), (await readFile(path(file), "utf8")).replace(/\b[0-9a-f]{64}\b/g, helper));
}
await writeFile(path("agent.md"), await readFile(path("agent/v1.md")));
const pinned = ["agent/v1.md", "agent/v1/skill.md", "agent/v1/pairmybot.mjs"];
await writeFile(path("v1.sha256"), (await Promise.all(pinned.map(async (f) => `${await sha256(f)}  ${f}\n`))).join(""));
console.log(`Pinned helper ${helper}`);
