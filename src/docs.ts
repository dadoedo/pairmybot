import { readdir, readFile } from "node:fs/promises";
import type { Hono } from "hono";
import { openApiDocument } from "./api.js";
import type { Config } from "./config.js";
import type { AppEnv } from "./http.js";

/** URL path -> file in docs-site/. The files contain {{PUBLIC_BASE_URL}} and {{MAIL_FROM_ADDRESS}}. */
export const DOC_FILES: Record<string, string> = {
  "/": "index.html",
  "/agent.md": "agent.md",
  "/agent/v1.md": "agent/v1.md",
  "/agent/v1/skill.md": "agent/v1/skill.md",
  "/llms.txt": "llms.txt",
};

/**
 * Served byte for byte, never templated, so the SHA-256 pinned in the skill holds on every host.
 * text/plain, so a browser shows the helper instead of running it.
 */
export const RAW_FILES: Record<string, string> = {
  "/agent/v1/pairmybot.mjs": "agent/v1/pairmybot.mjs",
};

export const DOCS_DIR = new URL("../docs-site/", import.meta.url);

/** Third-party logos shown on the homepage, served at /assets/logos/<name>. Only these extensions are ever served. */
export const LOGO_DIR = "assets/logos/";
const LOGO_TYPES: Record<string, string> = { ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

/** File names (not paths) of the logo assets that exist in docs-site/assets/logos/. */
export async function logoFiles(): Promise<string[]> {
  const names = await readdir(new URL(LOGO_DIR, DOCS_DIR));
  return names.filter((n) => /^[a-z0-9][a-z0-9-]*\.[a-z]+$/.test(n) && LOGO_TYPES[n.slice(n.lastIndexOf("."))]).sort();
}

export async function renderDoc(file: string, cfg: Pick<Config, "publicBaseUrl" | "mailFromAddress">): Promise<string> {
  return (await readFile(new URL(file, DOCS_DIR), "utf8"))
    .replaceAll("{{PUBLIC_BASE_URL}}", cfg.publicBaseUrl)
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
  // An explicit allowlist read once at startup: each file gets its own route, so nothing else can be reached.
  for (const name of await logoFiles()) {
    const body = await readFile(new URL(LOGO_DIR + name, DOCS_DIR));
    const type = LOGO_TYPES[name.slice(name.lastIndexOf("."))]!;
    app.get(`/${LOGO_DIR}${name}`, (c) => c.body(body, 200, { "content-type": type, "cache-control": "public, max-age=86400" }));
  }
  const openapi = openApiDocument(cfg.publicBaseUrl);
  app.get("/openapi.json", (c) => c.json(openapi));
}
