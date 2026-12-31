// Optional IndexNow ping after a deploy. Not wired into production deploy.
// Usage: PUBLIC_BASE_URL=https://pairmybot.com npx tsx scripts/indexnow-ping.ts
import { sitemapPages } from "../src/site.js";

const base = process.env.PUBLIC_BASE_URL;
if (!base) throw new Error("PUBLIC_BASE_URL is required");
const key = "pairmybot-indexnow-7f3c9e2a1b84d056";
const host = new URL(base).host;
const body = {
  host,
  key,
  keyLocation: `${base}/pairmybot-indexnow.txt`,
  urlList: sitemapPages().map((p) => `${base}${p.path === "/" ? "/" : p.path}`),
};

const res = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify(body),
});
const text = await res.text();
if (!res.ok) {
  console.error(`IndexNow failed: ${res.status} ${text}`);
  process.exit(1);
}
console.log(`IndexNow accepted ${body.urlList.length} URLs (${res.status}).`);
