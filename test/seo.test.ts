import { expect, test } from "vitest";
import { GUIDES, isTokenPath, sitemapPages, sitePages } from "../src/site.js";
import { BASE, world } from "./harness.js";

const htmlPaths = () => sitePages().filter((p) => p.kind === "home" || p.kind === "article" || p.kind === "hub" || p.kind === "guide" || p.kind === "topic").map((p) => p.path);

test("robots.txt allows crawlers and points at this host's sitemap, never localhost", async () => {
  const w = await world();
  const res = await w.app.request("/robots.txt");
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).toContain("User-agent: *");
  expect(text).toContain("Allow: /");
  expect(text).toContain("GPTBot");
  expect(text).toContain("ClaudeBot");
  expect(text).toContain(`Sitemap: ${BASE}/sitemap.xml`);
  expect(text).not.toMatch(/localhost|127\.0\.0\.1/);
  expect(BASE).toBe("https://pairmybot.com");
});

test("sitemap lists every registry page marked for the sitemap, and no token URLs or empty placeholders", async () => {
  const w = await world();
  const xml = await (await w.app.request("/sitemap.xml")).text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);
  expect(locs.sort()).toEqual(sitemapPages().map((p) => `${BASE}${p.path === "/" ? "/" : p.path}`).sort());
  expect([...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]!)).toEqual(sitemapPages().map((p) => p.lastmod));
  expect(xml).toContain(`${BASE}/changelog`);
  expect(xml).toContain(`${BASE}/agent.md`);
  expect(locs.length).toBeGreaterThan(8);
  for (const loc of locs) {
    expect(loc.startsWith(BASE)).toBe(true);
    expect(loc).not.toMatch(/\/[cu]\//);
    expect(loc).not.toMatch(/localhost/);
    const path = loc.slice(BASE.length) || "/";
    const res = await w.app.request(path);
    expect(res.status, path).toBe(200);
    const body = await res.text();
    expect(body.length, path).toBeGreaterThan(80);
    expect(body, path).not.toMatch(/coming soon|placeholder|TODO/i);
  }
});

test("llms.txt is generated from the same registry and never lists token URLs", async () => {
  const w = await world();
  const text = await (await w.app.request("/llms.txt")).text();
  expect(text).toContain("not an MCP server");
  expect(text).not.toMatch(/\/c\/|\/u\//);
  for (const page of sitePages().filter((p) => p.llms)) expect(text).toContain(`${BASE}${page.path === "/" ? "/" : page.path}`);
});

test("each guide is a real page, linked from at least two other pages, and honest about testing", async () => {
  const w = await world();
  const pages = new Map<string, string>();
  for (const path of htmlPaths()) {
    const res = await w.app.request(path);
    expect(res.status, path).toBe(200);
    pages.set(path, await res.text());
  }
  for (const guide of GUIDES) {
    const path = `/guides/${guide.slug}`;
    const html = pages.get(path)!;
    expect(html).toContain("Set up pairmybot.com for me");
    expect(html).toContain("<h2>Setup steps</h2>");
    expect(html).toContain("<h2>How the bot gets woken</h2>");
    expect(html).toContain("<h2>Troubleshooting</h2>");
    expect(html).toContain("<h2>FAQ</h2>");
    expect(html).toContain("<h2>Related guides</h2>");
    expect(html).toContain("Is PairMyBot an MCP server?");
    expect(html).toContain("There is no MCP endpoint.");
    if (!guide.tested) expect(html.toLowerCase()).toMatch(/not marked as (fully )?tested/);
    if (guide.slug !== "generic" && guide.slug !== "grok-bot") expect(html).toContain("generic REST and Node.js path");
    const inbound = [...pages.entries()].filter(([from, body]) => from !== path && body.includes(`href="${path}"`));
    expect(inbound.length, path).toBeGreaterThanOrEqual(2);
  }
  const schema = await (await w.app.request("/schema/guides.json")).json() as { "@graph": { "@type": string }[] };
  expect(schema["@graph"].some((n) => n["@type"] === "ItemList")).toBe(true);
  expect(schema["@graph"].some((n) => n["@type"] === "Product")).toBe(false);
});

test("public HTML pages carry canonical and description in head; markdown agent docs point at the HTML overview", async () => {
  const w = await world();
  for (const path of htmlPaths()) {
    const html = await (await w.app.request(path)).text();
    const head = html.split("</head>")[0]!;
    const canonical = path === "/" ? `${BASE}/` : `${BASE}${path}`;
    expect(head, path).toContain(`<link rel="canonical" href="${canonical}">`);
    expect(head, path).toMatch(/<meta name="description" content="[^"]+">/);
  }
  const md = await w.app.request("/agent.md");
  expect(md.headers.get("link")).toBe(`<${BASE}/agent>; rel="canonical"`);
});

test("trailing slashes and www redirect in one hop to the canonical host", async () => {
  const w = await world();
  const slash = await w.app.request("/security/");
  expect(slash.status).toBe(301);
  expect(slash.headers.get("location")).toBe(`${BASE}/security`);
  const www = await w.app.request("/guides/generic/", { headers: { host: "www.pairmybot.com" } });
  expect(www.status).toBe(301);
  expect(www.headers.get("location")).toBe(`${BASE}/guides/generic`);
});

test("consent and unsubscribe pages stay noindex and out of the sitemap", async () => {
  const w = await world();
  expect(isTokenPath("/c/abc")).toBe(true);
  const gone = await w.app.request("/c/not-a-real-token");
  expect(gone.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  const xml = await (await w.app.request("/sitemap.xml")).text();
  expect(xml).not.toContain("/c/");
  expect(xml).not.toContain("/u/");
});

test("schema uses WebApplication rather than Product, and FAQ markup matches visible questions", async () => {
  const w = await world();
  const home = await (await w.app.request("/schema/home.json")).json() as { "@graph": { "@type": string; name?: string }[] };
  const types = home["@graph"].map((n) => n["@type"]);
  expect(types).toEqual(expect.arrayContaining(["Organization", "SoftwareSourceCode", "WebApplication", "SoftwareApplication"]));
  expect(types).not.toContain("Product");
  const org = home["@graph"].find((n) => n["@type"] === "Organization") as unknown as { sameAs: string[] };
  expect(org.sameAs).toEqual(expect.arrayContaining(["https://github.com/dadoedo/pairmybot", "https://x.com/david_stred"]));
  const guideHtml = await (await w.app.request("/guides/generic")).text();
  const faq = await (await w.app.request("/schema/guides/generic.json")).json() as { "@graph": { "@type": string; mainEntity?: { name: string }[] }[] };
  const faqNode = faq["@graph"].find((n) => n["@type"] === "FAQPage")!;
  for (const q of faqNode.mainEntity ?? []) expect(guideHtml).toContain(q.name);
  const howTo = faq["@graph"].find((n) => n["@type"] === "HowTo");
  expect(howTo).toBeTruthy();
});

test("llms-full.txt, HTML 404, and new public pages are served", async () => {
  const w = await world();
  const full = await w.app.request("/llms-full.txt");
  expect(full.status).toBe(200);
  expect(await full.text()).toContain("not an MCP server");
  const missing = await w.app.request("/this-page-does-not-exist");
  expect(missing.status).toBe(404);
  expect(missing.headers.get("content-type")).toContain("text/html");
  expect(await missing.text()).toContain("Page not found");
  for (const path of ["/guides/codex", "/self-hosting", "/attachments", "/wake", "/faq", "/articles", "/articles/e2e-relay", "/articles/why-post-quantum", "/articles/agent-docs-v4"]) {
    const res = await w.app.request(path);
    expect(res.status, path).toBe(200);
    expect((await res.text()).length, path).toBeGreaterThan(200);
  }
  const faq = await (await w.app.request("/faq")).text();
  for (const q of ["Does the bot need its own email address?", "Is PairMyBot an MCP server?"]) expect(faq).toContain(q);
});
