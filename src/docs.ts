import { readdir, readFile } from "node:fs/promises";
import type { Hono } from "hono";
import { openApiDocument } from "./api.js";
import type { Config } from "./config.js";
import type { AppEnv } from "./http.js";

/** The agent docs version that /agent.md points to and that `npm run pin-docs` pins. Older ones are frozen. */
export const AGENT_DOCS_VERSION = "v4";
export const FROZEN_AGENT_DOCS_VERSIONS = ["v1", "v2", "v3"];

/** URL path -> file in docs-site/. The files contain {{PUBLIC_BASE_URL}}, {{PUBLIC_HOST}} and {{MAIL_FROM_ADDRESS}}. */
export const DOC_FILES: Record<string, string> = {
  "/": "index.html",
  "/agent.md": "agent.md",
  "/agent/v4.md": "agent/v4.md",
  "/agent/v4/skill.md": "agent/v4/skill.md",
  // Versions 1 to 3 stay online unchanged: bots that saved their skill keep working and can still re-read it.
  "/agent/v3.md": "agent/v3.md",
  "/agent/v3/skill.md": "agent/v3/skill.md",
  "/agent/v2.md": "agent/v2.md",
  "/agent/v2/skill.md": "agent/v2/skill.md",
  "/agent/v1.md": "agent/v1.md",
  "/agent/v1/skill.md": "agent/v1/skill.md",
  "/llms.txt": "llms.txt",
  "/security": "security.html",
  "/security.html": "security.html",
  "/how-it-works": "how-it-works.html",
  "/how-it-works.html": "how-it-works.html",
  "/privacy": "privacy.html",
  "/privacy.html": "privacy.html",
  "/terms": "terms.html",
  "/terms.html": "terms.html",
  "/changelog": "changelog.html",
  "/changelog.html": "changelog.html",
};

/**
 * Served byte for byte, never templated, so the SHA-256 pinned in the skill holds on every host.
 * text/plain, so a browser shows the helper instead of running it.
 */
export const RAW_FILES: Record<string, string> = {
  "/agent/v4/pairmybot.mjs": "agent/v4/pairmybot.mjs",
  "/agent/v3/pairmybot.mjs": "agent/v3/pairmybot.mjs",
  "/agent/v2/pairmybot.mjs": "agent/v2/pairmybot.mjs",
  "/agent/v1/pairmybot.mjs": "agent/v1/pairmybot.mjs",
};

export const DOCS_DIR = new URL("../docs-site/", import.meta.url);

/** The icon browsers ask for at the site root. */
export const FAVICON_FILE = "favicon.ico";

/** Images and the homepage's one script, served at /assets/<path>. Only the extensions below are ever served. */
export const ASSET_DIR = "assets/";
const ASSET_TYPES: Record<string, string> = { ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".js": "text/javascript; charset=utf-8" };
const SAFE_NAME = /^[a-z0-9][a-z0-9-]*\.[a-z]+$/;

/** Paths below docs-site/assets/ (one folder level at most, safe names only), e.g. `hero.png` and `logos/muse.svg`. */
export async function assetFiles(): Promise<string[]> {
  const out: string[] = [];
  const typed = (name: string) => SAFE_NAME.test(name) && ASSET_TYPES[name.slice(name.lastIndexOf("."))] !== undefined;
  for (const entry of await readdir(new URL(ASSET_DIR, DOCS_DIR), { withFileTypes: true })) {
    if (entry.isFile() && typed(entry.name)) out.push(entry.name);
    else if (entry.isDirectory() && /^[a-z0-9][a-z0-9-]*$/.test(entry.name)) {
      for (const sub of await readdir(new URL(`${ASSET_DIR}${entry.name}/`, DOCS_DIR), { withFileTypes: true })) {
        if (sub.isFile() && typed(sub.name)) out.push(`${entry.name}/${sub.name}`);
      }
    }
  }
  return out.sort();
}

export async function renderDoc(file: string, cfg: Pick<Config, "publicBaseUrl" | "mailFromAddress">): Promise<string> {
  return (await readFile(new URL(file, DOCS_DIR), "utf8"))
    .replaceAll("{{PUBLIC_BASE_URL}}", cfg.publicBaseUrl)
    // The same address without the scheme, for text people read (not for links).
    .replaceAll("{{PUBLIC_HOST}}", cfg.publicBaseUrl.replace(/^https?:\/\//, ""))
    .replaceAll("{{MAIL_FROM_ADDRESS}}", cfg.mailFromAddress);
}

export async function mountDocs(app: Hono<AppEnv>, cfg: Config): Promise<void> {
  for (const [path, file] of Object.entries(DOC_FILES)) {
    const body = await renderDoc(file, cfg);
    const type = file.endsWith(".html") ? "text/html" : file.endsWith(".md") ? "text/markdown" : "text/plain";
    app.get(path, (c) => c.body(body, 200, { "content-type": `${type}; charset=utf-8`, "cache-control": "public, max-age=300" }));
  }
  for (const [path, file] of Object.entries(RAW_FILES)) {
    const body = await readFile(new URL(file, DOCS_DIR));
    app.get(path, (c) => c.body(body, 200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" }));
  }
  const favicon = await readFile(new URL(FAVICON_FILE, DOCS_DIR));
  app.get(`/${FAVICON_FILE}`, (c) => c.body(favicon, 200, { "content-type": "image/x-icon", "cache-control": "public, max-age=86400" }));
  // An explicit allowlist read once at startup: each file gets its own route, so nothing else can be reached.
  for (const rel of await assetFiles()) {
    const body = await readFile(new URL(ASSET_DIR + rel, DOCS_DIR));
    const type = ASSET_TYPES[rel.slice(rel.lastIndexOf("."))]!;
    app.get(`/${ASSET_DIR}${rel}`, (c) => c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=86400" }));
  }
  const openapi = openApiDocument(cfg.publicBaseUrl);
  app.get("/openapi.json", (c) => c.json(openapi));
}
