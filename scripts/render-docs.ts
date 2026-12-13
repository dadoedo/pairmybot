// Renders docs-site/ (plus openapi.json) to dist-docs/ so it can be hosted separately from the API.
// Usage: PUBLIC_BASE_URL=... MAIL_FROM=... npm run render-docs
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openApiDocument } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { DOC_FILES, ASSET_DIR, DOCS_DIR, FAVICON_FILE, RAW_FILES, assetFiles, renderDoc } from "../src/docs.js";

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
for (const rel of await assetFiles()) {
  await mkdir(dirname(join(out, ASSET_DIR, rel)), { recursive: true });
  await copyFile(new URL(ASSET_DIR + rel, DOCS_DIR), join(out, ASSET_DIR, rel));
}
await writeFile(join(out, "openapi.json"), JSON.stringify(openApiDocument(cfg.publicBaseUrl), null, 2));
console.log(`Rendered to ${out}/`);
