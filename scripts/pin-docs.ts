// Pins the helper's SHA-256 in the current agent docs (AGENT_DOCS_VERSION), copies agent/<version>.md
// to agent.md and rewrites docs-site/<version>.sha256. Run it after changing the helper or the current
// docs, but only before they are published: once bots have saved the skill, publish the next version
// instead (see README, "Agent docs"). Frozen versions are never touched.
// Usage: npm run pin-docs
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { AGENT_DOCS_VERSION as V, DOCS_DIR } from "../src/docs.js";

const path = (f: string) => new URL(f, DOCS_DIR);
const sha256 = async (f: string) => createHash("sha256").update(await readFile(path(f))).digest("hex");

const helper = await sha256(`agent/${V}/pairmybot.mjs`);
for (const file of [`agent/${V}.md`, `agent/${V}/skill.md`]) {
  // The helper hash is the only 64-digit hex string in these files.
  await writeFile(path(file), (await readFile(path(file), "utf8")).replace(/\b[0-9a-f]{64}\b/g, helper));
}
await writeFile(path("agent.md"), await readFile(path(`agent/${V}.md`)));
const pinned = [`agent/${V}.md`, `agent/${V}/skill.md`, `agent/${V}/pairmybot.mjs`];
await writeFile(path(`${V}.sha256`), (await Promise.all(pinned.map(async (f) => `${await sha256(f)}  ${f}\n`))).join(""));
console.log(`Pinned ${V} helper ${helper}`);
