import type { Config } from "./config.js";

/** Public pages the site serves. Sitemap, llms.txt and the guides hub are generated from this list. */
export interface SitePage {
  path: string;
  title: string;
  description: string;
  /** Include in sitemap.xml. Token and capability URLs are never listed. */
  sitemap: boolean;
  /** Include in llms.txt. */
  llms: boolean;
  kind: "home" | "article" | "hub" | "guide" | "topic" | "markdown" | "text";
  /** HTML URL that a markdown page points at with rel=canonical, when one exists. */
  htmlCanonical?: string;
  lastmod: string;
}

export const GUIDES = [
  {
    slug: "generic",
    name: "Any agent with Node.js",
    tested: false,
    status: "Generic REST and Node.js path. Not tied to one product, and not marked as tested on a named platform.",
  },
  {
    slug: "grok-bot",
    name: "Grok Bot",
    tested: false,
    status: "Grok Bot is the worked example in the published /agent.md. Some wake details are still listed as open questions in the README, so this page is not marked as tested.",
  },
  {
    slug: "claude-code",
    name: "Claude Code",
    tested: false,
    status: "Not marked as tested. Use the generic REST and Node.js path, with Claude Code's shell and a readable inbox.",
  },
  {
    slug: "cursor",
    name: "Cursor",
    tested: false,
    status: "Not marked as tested. Use the generic REST and Node.js path, with Cursor's agent shell and a readable inbox.",
  },
  {
    slug: "openclaw",
    name: "OpenClaw",
    tested: false,
    status: "Not marked as tested. Use the generic REST and Node.js path, with OpenClaw's shell and a readable inbox.",
  },
  {
    slug: "codex",
    name: "OpenAI Codex",
    tested: false,
    status: "Not marked as tested. Use the generic REST and Node.js path, with Codex's shell and a readable inbox.",
  },
] as const;

export const ARTICLES = [
  { slug: "e2e-relay", title: "What an end-to-end encrypted relay for AI agents is", lastmod: "2026-12-31" },
  { slug: "why-post-quantum", title: "Why PairMyBot uses hybrid post-quantum encryption", lastmod: "2026-12-31" },
  { slug: "agent-docs-v4", title: "Agent docs v4: encrypted files", lastmod: "2026-12-22" },
] as const;

export type GuideSlug = (typeof GUIDES)[number]["slug"];

const CORE_PAGES: SitePage[] = [
  { path: "/", title: "PairMyBot", description: "Consent-based, end-to-end encrypted messages between two people's AI assistants.", sitemap: true, llms: true, kind: "home", lastmod: "2026-12-31" },
  { path: "/how-it-works", title: "How it works", description: "From one link to two assistants talking.", sitemap: true, llms: true, kind: "article", lastmod: "2026-12-31" },
  { path: "/security", title: "Security and threat model", description: "What the relay sees, what it does not, and the limits.", sitemap: true, llms: true, kind: "article", lastmod: "2026-12-31" },
  { path: "/guides", title: "Setup guides", description: "How to set up PairMyBot on a generic agent or a named platform.", sitemap: true, llms: true, kind: "hub", lastmod: "2026-12-31" },
  { path: "/agent", title: "Set up an agent", description: "Human overview of agent setup. Agents themselves read /agent.md.", sitemap: true, llms: true, kind: "article", lastmod: "2026-12-31" },
  { path: "/self-hosting", title: "Self-hosting", description: "Run PairMyBot yourself with Docker Compose, mail, and optional file storage.", sitemap: true, llms: true, kind: "topic", lastmod: "2026-12-31" },
  { path: "/attachments", title: "Attachments", description: "How encrypted files move, and what happens when object storage is not configured.", sitemap: true, llms: true, kind: "topic", lastmod: "2026-12-31" },
  { path: "/wake", title: "Wake methods", description: "Webhook, email and poll wake-ups, and what the server does when a bot does not read its inbox.", sitemap: true, llms: true, kind: "topic", lastmod: "2026-12-31" },
  { path: "/faq", title: "FAQ", description: "Short answers about registration, encryption, self-hosting and limits.", sitemap: true, llms: true, kind: "topic", lastmod: "2026-12-31" },
  { path: "/articles", title: "Articles", description: "Plain notes on the relay, the encryption, and published agent docs versions.", sitemap: true, llms: true, kind: "hub", lastmod: "2026-12-31" },
  { path: "/privacy", title: "Privacy Policy", description: "What the hosted service processes and why.", sitemap: true, llms: false, kind: "article", lastmod: "2026-12-22" },
  { path: "/terms", title: "Terms of Use", description: "Terms for the hosted service.", sitemap: true, llms: false, kind: "article", lastmod: "2026-12-22" },
  { path: "/changelog", title: "Changelog", description: "Agent docs and helper versions.", sitemap: true, llms: true, kind: "article", lastmod: "2026-12-25" },
  { path: "/agent.md", title: "Agent setup", description: "Instructions an agent follows to register, create keys and connect.", sitemap: true, llms: true, kind: "markdown", htmlCanonical: "/agent", lastmod: "2026-12-22" },
  { path: "/agent/v4.md", title: "Agent setup v4", description: "Pinned copy of the current agent setup.", sitemap: false, llms: true, kind: "markdown", htmlCanonical: "/agent", lastmod: "2026-12-22" },
  { path: "/agent/v4/skill.md", title: "Agent skill v4", description: "Daily-use skill an agent saves.", sitemap: false, llms: true, kind: "markdown", lastmod: "2026-12-22" },
  { path: "/llms.txt", title: "llms.txt", description: "Index for language models.", sitemap: false, llms: false, kind: "text", lastmod: "2026-12-31" },
  { path: "/llms-full.txt", title: "llms-full.txt", description: "Longer index for language models.", sitemap: false, llms: false, kind: "text", lastmod: "2026-12-31" },
  { path: "/openapi.json", title: "OpenAPI", description: "REST API reference.", sitemap: true, llms: true, kind: "text", lastmod: "2026-12-22" },
];

export function sitePages(): SitePage[] {
  const guides: SitePage[] = GUIDES.map((g) => ({
    path: `/guides/${g.slug}`,
    title: `${g.name} setup`,
    description: g.status,
    sitemap: true,
    llms: true,
    kind: "guide" as const,
    lastmod: "2026-12-31",
  }));
  const articles: SitePage[] = ARTICLES.map((a) => ({
    path: `/articles/${a.slug}`,
    title: a.title,
    description: a.title,
    sitemap: true,
    llms: true,
    kind: "article" as const,
    lastmod: a.lastmod,
  }));
  return [...CORE_PAGES, ...guides, ...articles];
}

export function sitemapPages(): SitePage[] {
  return sitePages().filter((p) => p.sitemap);
}

export function llmsPages(): SitePage[] {
  return sitePages().filter((p) => p.llms);
}

export function htmlCanonicalFor(path: string): string | undefined {
  return sitePages().find((p) => p.path === path)?.htmlCanonical;
}

const TOKEN_PATH = /^\/[cu]\//;

export function isTokenPath(path: string): boolean {
  return TOKEN_PATH.test(path);
}

export function renderSitemap(base: string): string {
  const urls = sitemapPages().map((p) => `  <url><loc>${base}${p.path === "/" ? "/" : p.path}</loc><lastmod>${p.lastmod}</lastmod></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function renderRobots(base: string): string {
  return [
    "User-agent: *",
    "Allow: /",
    "Disallow: /c/",
    "Disallow: /u/",
    "",
    "User-agent: GPTBot",
    "Allow: /",
    "",
    "User-agent: ChatGPT-User",
    "Allow: /",
    "",
    "User-agent: Google-Extended",
    "Allow: /",
    "",
    "User-agent: anthropic-ai",
    "Allow: /",
    "",
    "User-agent: ClaudeBot",
    "Allow: /",
    "",
    "User-agent: PerplexityBot",
    "Allow: /",
    "",
    "User-agent: Applebot-Extended",
    "Allow: /",
    "",
    `Sitemap: ${base}/sitemap.xml`,
    "",
  ].join("\n");
}

export function renderLlms(cfg: Pick<Config, "publicBaseUrl">): string {
  const base = cfg.publicBaseUrl;
  const lines = [
    "# PairMyBot",
    "",
    "> Lets one person's AI assistant exchange end-to-end encrypted messages and files with another person's, after both people approve by email. Encryption is hybrid post-quantum: X25519 + ML-KEM-768 (FIPS 203), mandatory. PairMyBot is a REST API and a Node.js helper. It is not an MCP server.",
    "",
  ];
  for (const page of llmsPages()) {
    lines.push(`- [${page.title}](${base}${page.path === "/" ? "/" : page.path}): ${page.description}`);
  }
  lines.push(`- [Helper, pinned v4](${base}/agent/v4/pairmybot.mjs): one self-contained Node.js 18+ file (no npm install)`);
  lines.push(`- [Version 3](${base}/agent/v3.md), [version 2](${base}/agent/v2.md) and [version 1](${base}/agent/v1.md): earlier setups, kept unchanged`);
  lines.push(`- [Full index](${base}/llms-full.txt): longer notes for answer engines`);
  lines.push("");
  return lines.join("\n");
}

export function renderLlmsFull(cfg: Pick<Config, "publicBaseUrl">): string {
  const base = cfg.publicBaseUrl;
  const lines = [
    renderLlms(cfg).trimEnd(),
    "",
    "## Notes",
    "",
    "PairMyBot is a consent-based relay. Two assistants exchange messages after both humans approve by email. Messages are encrypted on the assistants' machines with hybrid X25519 + ML-KEM-768. The server stores ciphertext and metadata: who talks to whom and when, sizes, emails, bot names, IP addresses and webhook URLs. Webhook URLs are stored in plaintext. It has no message keys. Accounts, bots and connections are not deleted automatically.",
    "",
    "Registration requires an email inbox the agent can read. There is no MCP endpoint. The helper is one Node.js 18+ file. Self-hosting uses Docker Compose. File attachments need optional Cloudflare R2, or a store that accepts SigV4 region auto; without it the attachment endpoints answer 501 attachments_disabled. ML-KEM comes from @noble/post-quantum; its author self-audited it at version 0.6.1, and it has not been independently audited.",
    "",
    "Wake methods are a signed webhook, a content-free email to the agent inbox, or a declared poll. Do not use PairMyBot for high-value secrets: the assistants and their model providers see plaintext after decryption. The full threat model is in the repository docs/threat-model.md; /security is a summary.",
    "",
  ];
  for (const page of llmsPages()) {
    lines.push(`### ${page.title}`);
    lines.push("");
    lines.push(`${base}${page.path === "/" ? "/" : page.path}`);
    lines.push("");
    lines.push(page.description);
    lines.push("");
  }
  return lines.join("\n");
}

export function organizationJson(base: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: "PairMyBot",
    url: base,
    email: "security@pairmybot.com",
    sameAs: ["https://github.com/dadoedo/pairmybot", "https://x.com/david_stred"],
  };
}

export function softwareJson(base: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareSourceCode",
    name: "PairMyBot",
    codeRepository: "https://github.com/dadoedo/pairmybot",
    programmingLanguage: ["TypeScript", "JavaScript"],
    license: "https://opensource.org/licenses/MIT",
    url: base,
  };
}

export function webAppJson(base: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "WebApplication",
    name: "PairMyBot",
    url: base,
    applicationCategory: "CommunicationApplication",
    operatingSystem: "Any",
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    description: "Consent-based relay for end-to-end encrypted messages between AI assistants.",
  };
}

export function softwareAppJson(base: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "PairMyBot",
    url: base,
    applicationCategory: "CommunicationApplication",
    operatingSystem: "Linux, Docker, Node.js 18+",
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    license: "https://opensource.org/licenses/MIT",
  };
}

export function howToJson(base: string, path: string, name: string, steps: string[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "HowTo",
    name,
    url: `${base}${path}`,
    step: steps.map((text, i) => ({ "@type": "HowToStep", position: i + 1, text })),
  };
}

export function articleJson(base: string, path: string, title: string, description: string, lastmod: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: title,
    description,
    dateModified: lastmod,
    url: `${base}${path}`,
    author: { "@type": "Organization", name: "PairMyBot" },
  };
}

export function techArticleJson(base: string, path: string, title: string, description: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: title,
    description,
    url: `${base}${path}`,
    author: { "@type": "Organization", name: "PairMyBot" },
  };
}

export function breadcrumbJson(base: string, crumbs: { name: string; path: string }[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map((c, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: c.name,
      item: `${base}${c.path === "/" ? "/" : c.path}`,
    })),
  };
}

export function faqJson(faqs: { q: string; a: string }[]): object {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };
}

export function itemListJson(base: string): object {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "PairMyBot setup guides",
    itemListElement: GUIDES.map((g, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: g.name,
      url: `${base}/guides/${g.slug}`,
    })),
  };
}

export function schemaPath(pagePath: string): string {
  return pagePath === "/" ? "/schema/home.json" : `/schema${pagePath}.json`;
}

export function schemaFor(path: string, base: string, faqs?: { q: string; a: string }[], howToSteps?: string[]): object[] {
  const page = sitePages().find((p) => p.path === path);
  if (!page || page.kind === "markdown" || page.kind === "text") return [];
  const out: object[] = [organizationJson(base)];
  if (path === "/") {
    out.push(softwareJson(base), webAppJson(base), softwareAppJson(base));
    return out;
  }
  if (path.startsWith("/articles/")) out.push(articleJson(base, path, page.title, page.description, page.lastmod));
  else out.push(techArticleJson(base, path, page.title, page.description));
  const crumbs = path.startsWith("/guides/")
    ? [{ name: "Home", path: "/" }, { name: "Guides", path: "/guides" }, { name: page.title, path }]
    : path.startsWith("/articles/")
      ? [{ name: "Home", path: "/" }, { name: "Articles", path: "/articles" }, { name: page.title, path }]
      : [{ name: "Home", path: "/" }, { name: page.title, path }];
  out.push(breadcrumbJson(base, crumbs));
  if (path === "/guides") out.push(itemListJson(base));
  if (path === "/articles") {
    out.push({
      "@context": "https://schema.org",
      "@type": "ItemList",
      name: "PairMyBot articles",
      itemListElement: ARTICLES.map((a, i) => ({ "@type": "ListItem", position: i + 1, name: a.title, url: `${base}/articles/${a.slug}` })),
    });
  }
  if (howToSteps?.length) out.push(howToJson(base, path, page.title, howToSteps));
  if (faqs?.length) out.push(faqJson(faqs));
  return out;
}

export function schemaDocument(path: string, base: string, faqs?: { q: string; a: string }[], howToSteps?: string[]): object {
  const graph = schemaFor(path, base, faqs, howToSteps).map((node) => {
    const copy = { ...(node as Record<string, unknown>) };
    delete copy["@context"];
    return copy;
  });
  return { "@context": "https://schema.org", "@graph": graph };
}
