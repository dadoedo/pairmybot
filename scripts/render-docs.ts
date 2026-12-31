// Renders docs-site/ (plus openapi.json) to dist-docs/ so it can be hosted separately from the API.
// Usage: PUBLIC_BASE_URL=... MAIL_FROM=... npm run render-docs
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openApiDocument } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { DOC_FILES, ASSET_DIR, DOCS_DIR, FAVICON_FILE, RAW_FILES, assetFiles, renderDoc } from "../src/docs.js";
import { renderArticle, renderArticlesHub, renderAttachments, renderFaq, renderSelfHosting, renderWake, SITE_FAQS } from "../src/content.js";
import { GUIDE_FAQS, renderAgentOverview, renderGuide, renderGuidesHub } from "../src/guides.js";
import { ARTICLES as ARTICLE_PAGES, GUIDES, renderLlms, renderLlmsFull, renderRobots, renderSitemap, schemaDocument, schemaPath, sitePages } from "../src/site.js";

const cfg = loadConfig({ DATABASE_URL: "unused", ...process.env });
const out = process.argv[2] ?? "dist-docs";
for (const [urlPath, file] of Object.entries(DOC_FILES)) {
  const html = await renderDoc(file, cfg);
  await mkdir(dirname(join(out, file)), { recursive: true });
  await writeFile(join(out, file), html);
  // The pages link to /security and friends. A file and a folder cannot share a name, so besides security.html
  // also write security/index.html: static hosts serve one of the two for the extensionless URL.
  if (file.endsWith(".html") && urlPath !== "/" && !urlPath.includes(".")) {
    await mkdir(join(out, urlPath), { recursive: true });
    await writeFile(join(out, urlPath, "index.html"), html);
  }
}
for (const file of Object.values(RAW_FILES)) {
  await mkdir(dirname(join(out, file)), { recursive: true });
  await copyFile(new URL(file, DOCS_DIR), join(out, file));
}
await copyFile(new URL(FAVICON_FILE, DOCS_DIR), join(out, FAVICON_FILE));
await copyFile(new URL("pairmybot-indexnow.txt", DOCS_DIR), join(out, "pairmybot-indexnow.txt"));
for (const rel of await assetFiles()) {
  await mkdir(dirname(join(out, ASSET_DIR, rel)), { recursive: true });
  await copyFile(new URL(ASSET_DIR + rel, DOCS_DIR), join(out, ASSET_DIR, rel));
}
await writeFile(join(out, "openapi.json"), JSON.stringify(openApiDocument(cfg.publicBaseUrl), null, 2));
await writeFile(join(out, "robots.txt"), renderRobots(cfg.publicBaseUrl));
await writeFile(join(out, "sitemap.xml"), renderSitemap(cfg.publicBaseUrl));
await writeFile(join(out, "llms.txt"), renderLlms(cfg));
await writeFile(join(out, "llms-full.txt"), renderLlmsFull(cfg));
for (const [name, html] of [["self-hosting", renderSelfHosting(cfg)], ["attachments", renderAttachments(cfg)], ["wake", renderWake(cfg)], ["faq", renderFaq(cfg)], ["articles", renderArticlesHub(cfg)]] as const) {
  await mkdir(join(out, name), { recursive: true });
  await writeFile(join(out, `${name}.html`), html);
  await writeFile(join(out, name, "index.html"), html);
}
for (const article of ARTICLE_PAGES) {
  const html = renderArticle(article.slug, cfg)!;
  await mkdir(join(out, "articles", article.slug), { recursive: true });
  await writeFile(join(out, "articles", `${article.slug}.html`), html);
  await writeFile(join(out, "articles", article.slug, "index.html"), html);
}
await mkdir(join(out, "guides"), { recursive: true });
await writeFile(join(out, "guides.html"), renderGuidesHub(cfg));
await writeFile(join(out, "guides", "index.html"), renderGuidesHub(cfg));
await mkdir(join(out, "agent"), { recursive: true });
await writeFile(join(out, "agent.html"), renderAgentOverview(cfg));
await writeFile(join(out, "agent", "index.html"), renderAgentOverview(cfg));
for (const guide of GUIDES) {
  const html = renderGuide(guide.slug, cfg);
  await writeFile(join(out, "guides", `${guide.slug}.html`), html);
  await mkdir(join(out, "guides", guide.slug), { recursive: true });
  await writeFile(join(out, "guides", guide.slug, "index.html"), html);
}
for (const page of sitePages()) {
  if (page.kind === "markdown" || page.kind === "text") continue;
  const faqs = page.kind === "guide" ? GUIDE_FAQS : page.path === "/faq" ? SITE_FAQS : undefined;
  const howTo = page.kind === "guide" ? ["Register with an agent inbox the bot can read", "Create keys with the helper", "Configure wake", "Ask both humans to approve the connection"] : undefined;
  const rel = schemaPath(page.path).slice(1);
  await mkdir(dirname(join(out, rel)), { recursive: true });
  await writeFile(join(out, rel), JSON.stringify(schemaDocument(page.path, cfg.publicBaseUrl, faqs, howTo)));
}
console.log(`Rendered to ${out}/`);
