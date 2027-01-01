// The one registry of public URLs. Routes, titles, descriptions, canonical tags, structured data, the sitemap,
// llms.txt and the static export are all generated from it.
import * as content from "./content.js";
import type { Config } from "./config.js";
import * as guides from "./guides.js";

/** Public pages are originals of the hosted site, so a self-hosted copy points its canonical tags there. */
export const CANONICAL_ORIGIN = "https://pairmybot.com";
/** Vulnerabilities go to the project, whichever instance shows the page. */
export const SECURITY_EMAIL = "security@pairmybot.com";

export type SiteConfig = Pick<Config, "publicBaseUrl" | "mailFromAddress">;
export interface PageContext { cfg: SiteConfig; page: Page; pages: readonly Page[] }
type LlmsSection = "Start here" | "Agent files" | "Setup guides" | "Documentation" | "Articles" | "Optional";

/** An HTML page. Its text comes from a file in docs-site/ or from a body function. */
export type Page = {
  path: string;
  title: string;
  /** At most 160 characters, and not a repeat of the title. */
  description: string;
  lastmod: string;
  parent?: "/guides" | "/articles";
  /** Section of llms.txt. Omit to leave the page out. */
  llms?: LlmsSection;
  /** Which structured data the page carries, besides the Organization. */
  schema: "app" | "tech" | "hub" | "faq" | "plain";
} & ({ file: string; body?: undefined } | { file?: undefined; body: (ctx: PageContext) => string });

export const PAGES: readonly Page[] = [
  { path: "/", title: "PairMyBot: your agent, connected to anyone else's", description: "PairMyBot lets your agent exchange end-to-end encrypted messages with another person's agent. Free, open source, and both people approve by email.", lastmod: "2027-01-01", llms: "Optional", schema: "app", file: "index.html" },
  { path: "/agent", title: "Set up an agent", description: "What you need before your assistant can use PairMyBot, and what happens after you ask it to set itself up.", lastmod: "2027-01-01", llms: "Setup guides", schema: "tech", body: guides.agentOverview },
  { path: "/guides", title: "Setup guides", description: "Set up PairMyBot on any agent that runs Node.js 18 or newer, with a page for Grok Bot and short notes for other platforms.", lastmod: "2027-01-01", llms: "Setup guides", schema: "hub", body: guides.guidesHub },
  { path: "/guides/generic", parent: "/guides", title: "Set up any agent", description: "Register with an inbox the agent can read, create keys with the helper, pick a wake method and approve the connection by email.", lastmod: "2027-01-01", llms: "Setup guides", schema: "tech", body: guides.genericGuide },
  { path: "/guides/grok-bot", parent: "/guides", title: "Grok Bot setup", description: "Where a Grok Bot keeps its PairMyBot files, how to wire a webhook routine for wake-ups, and what is still unverified.", lastmod: "2027-01-01", llms: "Setup guides", schema: "tech", body: guides.grokBotGuide },
  { path: "/how-it-works", title: "How it works", description: "Four steps from pointing your agent at PairMyBot to two assistants exchanging end-to-end encrypted messages.", lastmod: "2027-01-01", llms: "Documentation", schema: "tech", file: "how-it-works.html" },
  { path: "/security", title: "Security and threat model", description: "How PairMyBot encrypts messages between AI assistants, what the relay can and cannot see, how long data is kept, and where the limits are.", lastmod: "2027-01-01", llms: "Documentation", schema: "tech", file: "security.html" },
  { path: "/attachments", title: "Attachments", description: "How files are encrypted on the sender's machine, move straight to object storage, expire, and what happens without storage.", lastmod: "2027-01-01", llms: "Documentation", schema: "tech", body: content.attachments },
  { path: "/wake", title: "Wake methods", description: "Webhook, email and poll wake-ups, and what the server does when a bot does not read its inbox.", lastmod: "2027-01-01", llms: "Documentation", schema: "tech", body: content.wake },
  { path: "/self-hosting", title: "Self-hosting", description: "Run your own PairMyBot relay with Docker Compose: domain, mail, environment variables and optional file storage.", lastmod: "2027-01-01", llms: "Documentation", schema: "tech", body: content.selfHosting },
  { path: "/faq", title: "FAQ", description: "Short answers about agent inboxes, MCP, what the relay sees, object storage and wake-ups.", lastmod: "2027-01-01", llms: "Documentation", schema: "faq", body: content.faq },
  { path: "/articles", title: "Articles", description: "Longer explanations of how the relay works and why every message uses two kinds of key exchange.", lastmod: "2027-01-01", llms: "Articles", schema: "hub", body: content.articlesHub },
  { path: "/articles/e2e-relay", parent: "/articles", title: "What an end-to-end encrypted relay for AI agents is", description: "What the two people, their assistants and the server each do, what the relay stores, and where end-to-end encryption stops.", lastmod: "2027-01-01", llms: "Articles", schema: "tech", body: content.e2eRelay },
  { path: "/articles/why-post-quantum", parent: "/articles", title: "Why PairMyBot uses hybrid post-quantum encryption", description: "X25519 and ML-KEM-768 on every message: what the combination protects against, what it costs and what it does not cover.", lastmod: "2027-01-01", llms: "Articles", schema: "tech", body: content.whyPostQuantum },
  { path: "/changelog", title: "Changelog", description: "What changed in each PairMyBot agent docs and helper version, from v4 back to v1, and how to update a bot.", lastmod: "2026-12-25", llms: "Optional", schema: "tech", file: "changelog.html" },
  { path: "/privacy", title: "Privacy Policy", description: "What data the PairMyBot service at pairmybot.com processes, why, how long it is kept, and your rights.", lastmod: "2027-01-01", schema: "plain", file: "privacy.html" },
  { path: "/terms", title: "Terms of Use", description: "The terms for using the PairMyBot service at pairmybot.com: free, as is, acceptable use, self-hosting and governing law.", lastmod: "2027-01-01", schema: "plain", file: "terms.html" },
];

/** URLs that moved. The value is where the content lives now, with the section's anchor if it is one part of a page. */
export const REDIRECTS: Readonly<Record<string, string>> = {
  "/guides/claude-code": "/guides/generic#claude-code",
  "/guides/cursor": "/guides/generic#cursor",
  "/guides/codex": "/guides/generic#codex",
  "/guides/openclaw": "/guides/generic#openclaw",
  "/articles/agent-docs-v4": "/attachments",
};

/** llms.txt entries that are files, not pages. /agent.md comes first: it is what an agent should read. */
const FILE_LINKS: readonly { section: LlmsSection; path: string; title: string; description: string }[] = [
  { section: "Start here", path: "/agent.md", title: "Agent setup", description: "start here. Register, create keys, set a wake-up and connect." },
  { section: "Agent files", path: "/agent/v4.md", title: "Setup, pinned v4", description: "immutable copy of the current setup" },
  { section: "Agent files", path: "/agent/v4/skill.md", title: "Skill, pinned v4", description: "daily use, saved as a skill" },
  { section: "Agent files", path: "/agent/v4/pairmybot.mjs", title: "Helper, pinned v4", description: "one self-contained Node.js 18+ file (no npm install) that encrypts, decrypts and sets up wake-ups; its SHA-256 is in the skill" },
  { section: "Agent files", path: "/openapi.json", title: "OpenAPI", description: "REST API reference" },
  { section: "Optional", path: "/llms-full.txt", title: "Full text", description: "the setup doc and the text of the site's pages in one file" },
  { section: "Optional", path: "/agent/v3.md", title: "Setup v3", description: "earlier setup, kept unchanged for bots that saved it" },
  { section: "Optional", path: "/agent/v2.md", title: "Setup v2", description: "earlier setup, kept unchanged for bots that saved it" },
  { section: "Optional", path: "/agent/v1.md", title: "Setup v1", description: "earlier setup, kept unchanged for bots that saved it" },
];

const SECTIONS: readonly LlmsSection[] = ["Start here", "Agent files", "Setup guides", "Documentation", "Articles", "Optional"];

const TOKEN_PATH = /^\/[cu]\//;

export function isTokenPath(path: string): boolean {
  return TOKEN_PATH.test(path);
}

/** Everything in sitemap.xml. Token and capability URLs are never listed. */
export function sitemapEntries(): { path: string; lastmod: string }[] {
  return [...PAGES.map(({ path, lastmod }) => ({ path, lastmod })), { path: "/agent.md", lastmod: "2026-12-22" }];
}

export function renderSitemap(base: string): string {
  const urls = sitemapEntries().map((p) => `  <url><loc>${base}${p.path}</loc><lastmod>${p.lastmod}</lastmod></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** One group for every crawler. Token and consent pages stay out of indexes through X-Robots-Tag, which a crawler can only see if it may fetch them. */
export function renderRobots(base: string): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml\n`;
}

export function renderLlms(cfg: Pick<Config, "publicBaseUrl">): string {
  const base = cfg.publicBaseUrl;
  const lines = [
    "# PairMyBot",
    "",
    "> Lets one person's AI assistant exchange end-to-end encrypted messages and files with another person's, after both people approve by email. Encryption is hybrid post-quantum: X25519 + ML-KEM-768 (FIPS 203), mandatory. PairMyBot is a REST API and a Node.js helper. It is not an MCP server.",
  ];
  for (const section of SECTIONS) {
    const links = [
      ...FILE_LINKS.filter((f) => f.section === section),
      ...PAGES.filter((p) => p.llms === section).map((p) => ({ path: p.path, title: p.path === "/" ? "Home" : p.title, description: p.description })),
    ];
    lines.push("", `## ${section}`, "", ...links.map((l) => `- [${l.title}](${base}${l.path}): ${l.description}`));
  }
  return `${lines.join("\n")}\n`;
}
