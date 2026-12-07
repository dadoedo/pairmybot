import { readFile } from "node:fs/promises";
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

export const DOCS_DIR = new URL("../docs-site/", import.meta.url);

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
  const openapi = openApiDocument(cfg.publicBaseUrl);
  app.get("/openapi.json", (c) => c.json(openapi));
}
