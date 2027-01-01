import { expect, test } from "vitest";
import { SITE_FAQS } from "../src/content.js";
import { AGENT_DOCS_VERSION } from "../src/docs.js";
import { CANONICAL_ORIGIN, isTokenPath, PAGES, REDIRECTS, SECURITY_EMAIL, sitemapEntries } from "../src/site.js";
import { BASE, world } from "./harness.js";

type World = Awaited<ReturnType<typeof world>>;
type Node = { "@type": string; name?: string; url?: string; mainEntity?: { name: string }[] };

const BROWSER = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
const GUIDES = PAGES.filter((p) => p.parent === "/guides").map((p) => p.path);
const ARTICLES = PAGES.filter((p) => p.parent === "/articles").map((p) => p.path);

/** Every page of the registry, as served. */
async function rendered(w: World): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const { path } of PAGES) {
    const res = await w.app.request(path);
    expect(res.status, path).toBe(200);
    expect(res.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
    out.set(path, await res.text());
  }
  return out;
}

const one = (html: string, pattern: RegExp): string => {
  const found = [...html.matchAll(new RegExp(pattern, "g"))];
  expect(found, String(pattern)).toHaveLength(1);
  return found[0]![1]!;
};
const main = (html: string): string => html.split("<main")[1]!.split("</main>")[0]!;
/** The structured data as a crawler reads it: the text inside the script tag. */
const graph = (html: string): Node[] => {
  const data = JSON.parse(one(html, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/)) as { "@context": string; "@graph": Node[] };
  expect(data["@context"]).toBe("https://schema.org");
  return data["@graph"];
};

test("every page carries its structured data inline, with the expected types", async () => {
  const w = await world();
  const pages = await rendered(w);
  const expected: Record<string, string[]> = {
    app: ["Organization", "SoftwareSourceCode", "WebApplication"],
    tech: ["Organization", "TechArticle", "BreadcrumbList"],
    hub: ["Organization", "ItemList", "BreadcrumbList"],
    faq: ["Organization", "FAQPage", "BreadcrumbList"],
    plain: ["Organization", "BreadcrumbList"],
  };
  for (const page of PAGES) {
    const html = pages.get(page.path)!;
    expect(html, page.path).not.toMatch(/<script[^>]*application\/ld\+json[^>]*\ssrc=/);
    const nodes = graph(html);
    expect(nodes.map((n) => n["@type"]), page.path).toEqual(expected[page.schema]);
    expect(nodes[0]!.url).toBe(`${CANONICAL_ORIGIN}/`);
    expect(JSON.stringify(nodes), page.path).not.toMatch(/"(HowTo|Product|SoftwareApplication)"/);
  }
  expect(PAGES.filter((p) => p.schema === "faq").map((p) => p.path)).toEqual(["/faq"]);
  const questions = graph(pages.get("/faq")!).find((n) => n["@type"] === "FAQPage")!.mainEntity!.map((q) => q.name);
  expect(questions).toEqual(SITE_FAQS.map((f) => f.q));
  for (const q of questions) expect(main(pages.get("/faq")!)).toContain(`<h2>${q}</h2>`);
  expect((await w.app.request("/schema/home.json")).status).toBe(404);
});

test("titles and descriptions are unique, short and say more than the title", async () => {
  const pages = await rendered(await world());
  const titles = new Set<string>();
  const descriptions = new Set<string>();
  for (const page of PAGES) {
    const head = pages.get(page.path)!.split("</head>")[0]!;
    titles.add(one(head, /<title>([^<]+)<\/title>/));
    // The file-backed pages type their own heading; it has to agree with the registry.
    if (page.path !== "/") expect(one(pages.get(page.path)!, /<h1>([^<]+)<\/h1>/), page.path).toBe(page.title);
    descriptions.add(one(head, /<meta name="description" content="([^"]+)">/));
    expect(page.description.length, page.path).toBeLessThanOrEqual(160);
    expect(page.description.toLowerCase().startsWith(page.title.toLowerCase()), page.path).toBe(false);
    expect(one(head, /<link rel="canonical" href="([^"]+)">/), page.path).toBe(`${CANONICAL_ORIGIN}${page.path}`);
    expect(one(head, /<meta property="og:url" content="([^"]+)">/), page.path).toBe(`${CANONICAL_ORIGIN}${page.path}`);
    for (const tag of ['property="og:image"', 'property="og:image:width" content="1280"', 'property="og:image:height" content="720"', 'property="og:image:alt"', 'name="twitter:image"', 'name="twitter:image:alt"']) expect(head, `${page.path} ${tag}`).toContain(`<meta ${tag}`);
  }
  expect([titles.size, descriptions.size]).toEqual([PAGES.length, PAGES.length]);
});

test("robots.txt is one group that every crawler follows, and points at this host's sitemap", async () => {
  const res = await (await world()).app.request("/robots.txt");
  expect(res.status).toBe(200);
  // No named groups (a crawler reads only the group that names it) and no Disallow (a blocked page's noindex is never seen).
  expect(await res.text()).toBe("User-agent: *\nAllow: /\n\nSitemap: https://pairmybot.com/sitemap.xml\n");
});

test("sitemap lists the registry's pages and /agent.md, all live, and nothing else", async () => {
  const w = await world();
  const xml = await (await w.app.request("/sitemap.xml")).text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);
  expect(locs).toEqual([...PAGES.map((p) => p.path), "/agent.md"].map((p) => `${BASE}${p}`));
  expect([...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]!)).toEqual(sitemapEntries().map((p) => p.lastmod));
  for (const loc of locs) {
    const res = await w.app.request(loc.slice(BASE.length));
    expect(res.status, loc).toBe(200);
    expect(res.headers.get("x-robots-tag"), loc).toBeNull();
    expect(await res.text(), loc).not.toMatch(/coming soon|placeholder|TODO/i);
  }
});

test("llms.txt starts agents at /agent.md and groups the links under headings", async () => {
  const w = await world();
  const text = await (await w.app.request("/llms.txt")).text();
  expect(text).toContain("not an MCP server");
  expect(text.match(/^# .*$/gm)).toEqual(["# PairMyBot"]);
  expect(text.match(/^## .*$/gm)).toEqual(["## Start here", "## Agent files", "## Setup guides", "## Documentation", "## Articles", "## Optional"]);
  expect(/^- .*$/m.exec(text)![0]).toMatch(new RegExp(`^- \\[Agent setup\\]\\(${BASE}/agent\\.md\\): start here`));
  expect(text).not.toMatch(/not marked as tested/i);
  const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]!);
  expect(new Set(links).size).toBe(links.length);
  for (const link of links) {
    const res = await w.app.request(link.slice(BASE.length));
    expect(res.status, link).toBe(200);
  }
  for (const page of PAGES.filter((p) => p.llms)) expect(links).toContain(`${BASE}${page.path}`);
});

test("llms-full.txt holds the text of the pages, not markup or another index", async () => {
  const text = await (await (await world()).app.request("/llms-full.txt")).text();
  for (const phrase of ["### Step 6.", "### How a file moves", "ML-KEM is much younger than X25519", "Set up pairmybot.com for me", "Don't use it for secrets.", `(${BASE}/wake)`]) expect(text).toContain(phrase);
  expect(text).not.toMatch(/<\/?(article|p|a|h\d|li|ul|ol|code|pre|svg)\b/);
  expect(text).not.toMatch(/&(amp|lt|gt|quot);/);
  // Numbered lists stay numbered.
  for (const step of ["1. The sender's helper encrypts", "4. The recipient's helper downloads", "1. Make a private folder", "7. Ask to connect."]) expect(text).toContain(`\n${step}`);
});

test("token URLs stay out of the sitemap and llms files, and are noindexed", async () => {
  const w = await world();
  for (const path of ["/c/not-a-real-token", "/u/not-a-real-token"]) {
    expect(isTokenPath(path)).toBe(true);
    expect((await w.app.request(path)).headers.get("x-robots-tag"), path).toBe("noindex, nofollow");
  }
  for (const file of ["/sitemap.xml", "/llms.txt", "/llms-full.txt"]) {
    expect(await (await w.app.request(file)).text(), file).not.toMatch(new RegExp(`${BASE}/[cu]/`));
  }
});

test("moved guide and article URLs redirect in one hop and are listed nowhere", async () => {
  const w = await world();
  expect(Object.keys(REDIRECTS)).toEqual(["/guides/claude-code", "/guides/cursor", "/guides/codex", "/guides/openclaw", "/articles/agent-docs-v4"]);
  const listed = (await Promise.all(["/sitemap.xml", "/llms.txt", "/llms-full.txt"].map(async (f) => (await w.app.request(f)).text()))).join("\n");
  const pages = await rendered(w);
  for (const [from, to] of Object.entries(REDIRECTS)) {
    for (const path of [from, `${from}/`]) {
      const res = await w.app.request(path);
      expect([res.status, res.headers.get("location")], path).toEqual([301, `${BASE}${to}`]);
    }
    const [target, anchor] = to.split("#");
    expect(pages.has(target!), to).toBe(true);
    if (anchor) expect(pages.get(target!), to).toContain(`id="${anchor}"`);
    expect(listed, from).not.toContain(from);
    for (const [page, html] of pages) expect(html, `${page} links to ${from}`).not.toContain(`href="${from}"`);
  }
});

test("trailing slashes redirect with 301 and www with 308, both with the security headers", async () => {
  const w = await world();
  const slash = await w.app.request("/security/?a=1");
  expect([slash.status, slash.headers.get("location")]).toEqual([301, `${BASE}/security?a=1`]);
  const www = await w.app.request("/guides/codex/", { headers: { host: "www.pairmybot.com" } });
  expect([www.status, www.headers.get("location")]).toEqual([308, `${BASE}/guides/generic#codex`]);
  const query = await w.app.request("/guides/cursor?a=1");
  expect(query.headers.get("location")).toBe(`${BASE}/guides/generic?a=1#cursor`);
  const post = await w.app.request("/v1/register_bot", { method: "POST", body: "{}", headers: { host: "www.pairmybot.com" } });
  expect([post.status, post.headers.get("location")]).toEqual([308, `${BASE}/v1/register_bot`]);
  for (const res of [slash, www, post]) {
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
  }
});

test("a browser gets an HTML 404; agents, files and the API get JSON", async () => {
  const w = await world();
  const page = await w.app.request("/this-page-does-not-exist", { headers: BROWSER });
  expect([page.status, page.headers.get("content-type"), page.headers.get("x-robots-tag")]).toEqual([404, "text/html; charset=utf-8", "noindex"]);
  const html = await page.text();
  expect(html).toContain("Page not found");
  expect(html).toContain('<meta name="robots" content="noindex">');
  expect(html).not.toMatch(/rel="canonical"|og:url|ld\+json/);
  const machine: [string, Record<string, string>][] = [
    ["/this-page-does-not-exist", {}], ["/agent/v5.md", {}], ["/agent/v5.md", BROWSER], ["/agent/v5/pairmybot.mjs", {}],
    ["/v1", {}], ["/v1", BROWSER], ["/v1/nope", BROWSER], ["/missing.json", BROWSER], ["/.well-known/nope", { accept: "*/*" }],
  ];
  for (const [path, headers] of machine) {
    const res = await w.app.request(path, { headers });
    expect(res.status, path).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code, path).toBe("not_found");
  }
});

test("guides, wake methods and articles are linked from the text of at least two other pages", async () => {
  const pages = await rendered(await world());
  expect(GUIDES).toEqual(["/guides/generic", "/guides/grok-bot"]);
  expect(ARTICLES).toEqual(["/articles/e2e-relay", "/articles/why-post-quantum"]);
  for (const path of [...GUIDES, ...ARTICLES, "/wake"]) {
    const inbound = [...pages].filter(([from, html]) => from !== path && main(html).includes(`href="${path}"`));
    expect(inbound.length, path).toBeGreaterThanOrEqual(2);
  }
});

test("every internal link on every page leads to a page, and every fragment to an id", async () => {
  const w = await world();
  const pages = await rendered(w);
  for (const [from, html] of pages) {
    for (const [, href] of html.matchAll(/<a\b[^>]*href="(\/[^"]*)"/g)) {
      const [path, fragment] = href!.split("#") as [string, string?];
      expect((await w.app.request(path)).status, `${from} -> ${href}`).toBe(200);
      if (fragment) expect(pages.get(path), `${from} -> ${href}`).toContain(`id="${fragment}"`);
    }
  }
});

test("guides give the prompt and say what is untested; only the generic one covers other platforms", async () => {
  const pages = await rendered(await world());
  for (const path of GUIDES) {
    const html = pages.get(path)!;
    for (const part of ["Set up pairmybot.com for me", "<h2>Setup steps</h2>", "<h2>How the bot gets woken</h2>", "<h2>Troubleshooting</h2>"]) expect(html, path).toContain(part);
  }
  expect(pages.get("/guides/generic")).toContain("The project has not tested these platforms.");
  for (const id of ["claude-code", "cursor", "codex", "openclaw"]) expect(pages.get("/guides/generic")).toContain(`<h3 id="${id}">`);
  expect(pages.get("/guides/grok-bot")).toContain("<h2>Not verified yet</h2>");
  // The folder comes first: the token is saved into it and init writes the keys there.
  for (const path of GUIDES) expect(/<ol>\s*<li>([^\n]*)/.exec(pages.get(path)!)![1], path).toMatch(/folder/);
  expect(pages.get("/guides/generic")).toContain(`/agent/${AGENT_DOCS_VERSION}/pairmybot.mjs`);
  expect(pages.get("/")).toContain("Works with any agent that runs Node.js");
  expect(pages.get("/")).not.toMatch(/OpenClaw|Claude Code|Hermes|Muse/);
});

test("agent docs carry canonical Link headers; the frozen versions are noindexed", async () => {
  const w = await world();
  const headers = async (path: string) => {
    const res = await w.app.request(path);
    expect(res.status, path).toBe(200);
    return [res.headers.get("link"), res.headers.get("x-robots-tag")];
  };
  const canonical = (path: string) => `<${BASE}${path}>; rel="canonical"`;
  expect(await headers("/agent.md")).toEqual([canonical("/agent.md"), null]);
  expect(await headers("/agent/v4.md")).toEqual([canonical("/agent.md"), null]);
  expect(await headers("/agent/v4/skill.md")).toEqual([canonical("/agent/v4/skill.md"), null]);
  for (const v of ["v1", "v2", "v3"]) {
    expect(await headers(`/agent/${v}.md`)).toEqual([null, "noindex"]);
    expect(await headers(`/agent/${v}/skill.md`)).toEqual([canonical(`/agent/${v}/skill.md`), "noindex"]);
  }
});

test("a self-hosted copy points its pages at pairmybot.com and sends security reports to the project", async () => {
  const own = "https://relay.example.org";
  const w = await world({}, { PUBLIC_BASE_URL: own });
  for (const page of PAGES) {
    const html = await (await w.app.request(page.path)).text();
    expect(html, page.path).toContain(`<link rel="canonical" href="https://pairmybot.com${page.path}">`);
    expect(html, page.path).toContain(`<meta property="og:url" content="https://pairmybot.com${page.path}">`);
    expect(JSON.stringify(graph(html)), page.path).not.toContain("relay.example.org");
  }
  const security = await (await w.app.request("/security")).text();
  expect(SECURITY_EMAIL).toBe("security@pairmybot.com");
  expect(security).toContain(`<a href="mailto:${SECURITY_EMAIL}">${SECURITY_EMAIL}</a>`);
  expect(security).not.toContain("security@relay.example.org");
  // The instance's own files and API still name the instance.
  expect((await w.app.request("/agent.md")).headers.get("link")).toBe(`<${own}/agent.md>; rel="canonical"`);
  expect(((await (await w.app.request("/openapi.json")).json()) as { servers: unknown }).servers).toEqual([{ url: own }]);
});
