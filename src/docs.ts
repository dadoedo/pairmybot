import { readdir, readFile } from "node:fs/promises";
import type { Hono } from "hono";
import { openApiDocument } from "./api.js";
import type { Config } from "./config.js";
import { htmlToText } from "./html.js";
import type { AppEnv } from "./http.js";
import { layout, pageHead } from "./layout.js";
import { PAGES, renderLlms, renderRobots, renderSitemap, SECURITY_EMAIL, type Page, type SiteConfig } from "./site.js";

/** The agent docs version that /agent.md points to and that `npm run pin-docs` pins. Older ones are frozen. */
export const AGENT_DOCS_VERSION = "v4";
export const FROZEN_AGENT_DOCS_VERSIONS = ["v1", "v2", "v3"];

/** URL path -> agent doc in docs-site/. */
export const MARKDOWN_FILES: Record<string, string> = {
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
};

/** The URLs of a page that is a file in docs-site/. All but the homepage also answer with .html. */
const filePaths = (page: Page): string[] => (page.path === "/" ? [page.path] : [page.path, `${page.path}.html`]);

/**
 * URL path -> file in docs-site/, for everything read from a file. The files contain {{PUBLIC_BASE_URL}},
 * {{PUBLIC_HOST}}, {{MAIL_FROM_ADDRESS}} and {{SECURITY_EMAIL}}; the homepage also {{HEAD}}.
 */
export const DOC_FILES: Record<string, string> = {
  ...MARKDOWN_FILES,
  ...Object.fromEntries(PAGES.flatMap((page) => (page.file === undefined ? [] : filePaths(page).map((path) => [path, page.file] as const)))),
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

export async function renderDoc(file: string, cfg: SiteConfig): Promise<string> {
  return (await readFile(new URL(file, DOCS_DIR), "utf8"))
    .replaceAll("{{PUBLIC_BASE_URL}}", cfg.publicBaseUrl)
    // The same address without the scheme, for text people read (not for links).
    .replaceAll("{{PUBLIC_HOST}}", cfg.publicBaseUrl.replace(/^https?:\/\//, ""))
    .replaceAll("{{MAIL_FROM_ADDRESS}}", cfg.mailFromAddress)
    .replaceAll("{{SECURITY_EMAIL}}", SECURITY_EMAIL);
}

/** What goes inside <main>. */
async function pageBody(page: Page, cfg: SiteConfig): Promise<string> {
  return page.file === undefined ? page.body({ cfg, page, pages: PAGES }) : renderDoc(page.file, cfg);
}

export async function renderPage(page: Page, cfg: SiteConfig): Promise<string> {
  // The homepage is a whole document of its own and takes only its head tags from the registry.
  if (page.path === "/") return (await pageBody(page, cfg)).replace("{{HEAD}}", () => pageHead(page, cfg));
  return layout(page, cfg, await pageBody(page, cfg));
}

/** The setup doc and the text of every page llms.txt lists, for answer engines that read one file. */
export async function renderLlmsFull(cfg: SiteConfig): Promise<string> {
  const base = cfg.publicBaseUrl;
  const parts = [renderLlms(cfg).trimEnd(), `Source: ${base}/agent.md\n\n${(await renderDoc("agent.md", cfg)).trim()}`];
  for (const page of PAGES) {
    if (page.llms && page.path !== "/") parts.push(`Source: ${base}${page.path}\n\n${htmlToText(await pageBody(page, cfg), base)}`);
  }
  return `${parts.join("\n\n---\n\n")}\n`;
}

/** Canonical and robots headers for the agent docs, which have no head to put them in. */
function markdownHeaders(path: string, base: string): Record<string, string> {
  const headers: Record<string, string> = {};
  // The current setup doc is /agent.md; its pinned copy is the same text. A skill is its own original.
  const canonical = path === `/agent/${AGENT_DOCS_VERSION}.md` ? "/agent.md" : path === "/agent.md" || path.endsWith("/skill.md") ? path : undefined;
  if (canonical) headers.link = `<${base}${canonical}>; rel="canonical"`;
  if (FROZEN_AGENT_DOCS_VERSIONS.some((v) => path.startsWith(`/agent/${v}.`) || path.startsWith(`/agent/${v}/`))) headers["x-robots-tag"] = "noindex";
  return headers;
}

export async function mountDocs(app: Hono<AppEnv>, cfg: Config): Promise<void> {
  const serve = (path: string, body: string, type: string, extra: Record<string, string> = {}) =>
    app.get(path, (c) => c.body(body, 200, { "content-type": `${type}; charset=utf-8`, "cache-control": "public, max-age=300", ...extra }));
  // Everything is rendered once, at startup: it depends only on the configuration.
  for (const page of PAGES) {
    const body = await renderPage(page, cfg);
    for (const path of page.file === undefined ? [page.path] : filePaths(page)) serve(path, body, "text/html");
  }
  for (const [path, file] of Object.entries(MARKDOWN_FILES)) serve(path, await renderDoc(file, cfg), "text/markdown", markdownHeaders(path, cfg.publicBaseUrl));
  serve("/robots.txt", renderRobots(cfg.publicBaseUrl), "text/plain");
  serve("/sitemap.xml", renderSitemap(cfg.publicBaseUrl), "application/xml");
  serve("/llms.txt", renderLlms(cfg), "text/plain");
  serve("/llms-full.txt", await renderLlmsFull(cfg), "text/plain");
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
