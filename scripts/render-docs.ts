// Renders docs-site/ and the generated pages (plus openapi.json) to dist-docs/ so they can be hosted separately from the API.
// Usage: PUBLIC_BASE_URL=... MAIL_FROM=... npm run render-docs
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openApiDocument } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { ASSET_DIR, DOCS_DIR, FAVICON_FILE, MARKDOWN_FILES, RAW_FILES, assetFiles, renderDoc, renderLlmsFull, renderPage } from "../src/docs.js";
import { PAGES, renderLlms, renderRobots, renderSitemap } from "../src/site.js";

const cfg = loadConfig({ DATABASE_URL: "unused", ...process.env });
const out = process.argv[2] ?? "dist-docs";

async function write(file: string, content: string): Promise<void> {
  await mkdir(dirname(join(out, file)), { recursive: true });
  await writeFile(join(out, file), content);
}
async function copy(file: string): Promise<void> {
  await mkdir(dirname(join(out, file)), { recursive: true });
  await copyFile(new URL(file, DOCS_DIR), join(out, file));
}

for (const page of PAGES) {
  const html = await renderPage(page, cfg);
  // The pages link to /security and friends. A file and a folder cannot share a name, so besides security.html
  // also write security/index.html: static hosts serve one of the two for the extensionless URL.
  const name = page.path.slice(1);
  if (!name) await write("index.html", html);
  else for (const file of [`${name}.html`, `${name}/index.html`]) await write(file, html);
}
for (const file of Object.values(MARKDOWN_FILES)) await write(file, await renderDoc(file, cfg));
for (const file of [...Object.values(RAW_FILES), FAVICON_FILE]) await copy(file);
for (const rel of await assetFiles()) await copy(ASSET_DIR + rel);
await write("openapi.json", JSON.stringify(openApiDocument(cfg.publicBaseUrl), null, 2));
await write("robots.txt", renderRobots(cfg.publicBaseUrl));
await write("sitemap.xml", renderSitemap(cfg.publicBaseUrl));
await write("llms.txt", renderLlms(cfg));
await write("llms-full.txt", await renderLlmsFull(cfg));
console.log(`Rendered to ${out}/`);
