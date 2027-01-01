// The one layout: head tags for every page, and the header, footer and styles around every page but the homepage,
// which is a complete file of its own in docs-site/.
import { esc } from "./html.js";
import { jsonLd } from "./schema.js";
import { CANONICAL_ORIGIN, PAGES, type Page, type SiteConfig } from "./site.js";

const IMAGE_ALT = "A phone asks a bot to connect with Clara's bot. PairMyBot, shown as a handshake, passes the message along.";

function headTags(cfg: SiteConfig, opts: { title: string; documentTitle: string; description: string; canonical?: string; extra?: string }): string {
  const image = `${esc(cfg.publicBaseUrl)}/assets/hero.png`;
  return [
    `<title>${esc(opts.documentTitle)}</title>`,
    `<meta name="description" content="${esc(opts.description)}">`,
    opts.canonical ? `<link rel="canonical" href="${esc(opts.canonical)}">` : '<meta name="robots" content="noindex">',
    '<link rel="icon" href="/favicon.ico" sizes="any">',
    '<link rel="icon" type="image/png" href="/assets/favicon.png">',
    '<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="PairMyBot">',
    `<meta property="og:title" content="${esc(opts.title)}">`,
    `<meta property="og:description" content="${esc(opts.description)}">`,
    ...(opts.canonical ? [`<meta property="og:url" content="${esc(opts.canonical)}">`] : []),
    `<meta property="og:image" content="${image}">`,
    '<meta property="og:image:width" content="1280">',
    '<meta property="og:image:height" content="720">',
    `<meta property="og:image:alt" content="${esc(IMAGE_ALT)}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${esc(opts.title)}">`,
    `<meta name="twitter:description" content="${esc(opts.description)}">`,
    `<meta name="twitter:image" content="${image}">`,
    `<meta name="twitter:image:alt" content="${esc(IMAGE_ALT)}">`,
    ...(opts.extra ? [opts.extra] : []),
  ].join("\n");
}

export function pageHead(page: Page, cfg: SiteConfig): string {
  const home = page.path === "/";
  const alternate = home ? '<link rel="alternate" type="text/markdown" href="/agent.md" title="Agent instructions">\n' : "";
  return headTags(cfg, {
    title: page.title,
    documentTitle: home ? page.title : `${page.title} | PairMyBot`,
    description: page.description,
    canonical: `${CANONICAL_ORIGIN}${page.path}`,
    extra: `${alternate}<script type="application/ld+json">${jsonLd(page, PAGES)}</script>`,
  });
}

const CSS = `
:root {
  color-scheme: light;
  --white: #ffffff;
  --surface: #f5f5f7;
  --line: #e5e5e7;
  --line-strong: #d2d2d7;
  --ink: #1d1d1f;
  --black: #000000;
  --muted: #6e6e73;
  --font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Helvetica Neue", system-ui, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--white);
  color: var(--ink);
  font-family: var(--font);
  font-size: 17px;
  line-height: 1.55;
  letter-spacing: -0.01em;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--ink); text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
a:hover { text-decoration-color: currentColor; }
a:focus-visible { outline: 2px solid var(--black); outline-offset: 3px; border-radius: 4px; }
svg { display: block; flex: none; }
.wrap { width: 100%; max-width: 1080px; margin: 0 auto; padding: 0 24px; }

.wrap.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-top: 22px; padding-bottom: 22px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 500; font-size: 19px; letter-spacing: 0.03em; color: var(--ink); text-decoration: none; }
.brand img { display: block; width: 24px; height: 24px; }
.top nav { display: flex; gap: 24px; font-size: 14px; }
.top nav a { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); text-decoration: none; }
.top nav svg { width: 16px; height: 16px; }
.top nav a:hover { color: var(--black); }

article { max-width: 680px; margin: 0 auto; padding: clamp(24px, 5vw, 48px) 0 0; overflow-wrap: break-word; }
.back { display: inline-flex; align-items: center; gap: 6px; font-size: 15px; color: var(--muted); text-decoration: none; letter-spacing: 0; }
.back:hover { color: var(--black); }
h1 { margin: 28px 0 0; font-size: clamp(2.2rem, 5vw, 3.25rem); line-height: 1.08; font-weight: 600; letter-spacing: -0.03em; color: var(--black); text-wrap: balance; }
.lede { margin: 18px 0 0; font-size: 1.25rem; line-height: 1.4; color: var(--muted); letter-spacing: -0.015em; }
h2 { margin: 48px 0 0; font-size: 22px; line-height: 1.25; font-weight: 600; letter-spacing: -0.02em; color: var(--black); }
h3 { margin: 28px 0 0; font-size: 18px; line-height: 1.3; font-weight: 600; letter-spacing: -0.015em; color: var(--black); }
p { margin: 12px 0 0; }
ul, ol { margin: 12px 0 0; padding-left: 1.2em; }
li { margin: 6px 0 0; }
.callout { margin: 28px 0 0; padding: 18px 20px; background: var(--surface); border-radius: 18px; font-size: 18px; line-height: 1.45; color: var(--black); }
.callout p { margin: 0; }
.callout p + p { margin-top: 8px; }
code { font-family: var(--mono); font-size: .88em; letter-spacing: 0; background: var(--surface); padding: 1px 5px; border-radius: 5px; overflow-wrap: anywhere; }
pre { margin: 12px 0 0; padding: 14px 16px; background: var(--surface); border-radius: 14px; overflow: auto; }
pre code { padding: 0; background: none; overflow-wrap: normal; }
.when { margin: 8px 0 0; font-size: 15px; color: var(--muted); letter-spacing: 0; }
ol.steps { list-style: none; counter-reset: step; margin: 36px 0 0; padding: 0; }
.steps li { counter-increment: step; position: relative; margin: 0 0 32px; padding-left: 44px; }
.steps li::before { content: counter(step); position: absolute; left: 0; top: 0; width: 28px; height: 28px; border: 1px solid var(--line-strong); border-radius: 50%; display: grid; place-items: center; font-size: 14px; font-weight: 600; color: var(--ink); letter-spacing: 0; }
.steps h2 { margin: 0; font-size: 20px; line-height: 1.3; }
.steps p { margin-top: 6px; color: var(--muted); }

footer { margin-top: clamp(56px, 8vw, 96px); border-top: 1px solid var(--line); }
footer .wrap { padding-top: 22px; padding-bottom: 40px; font-size: 13px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 6px 10px; letter-spacing: 0; }
footer a { color: var(--muted); text-decoration-color: var(--line-strong); }
footer a:hover { color: var(--black); }

@media (min-width: 640px) {
  .wrap { padding: 0 32px; }
}
@media (max-width: 380px) {
  .wrap { padding: 0 16px; }
  .wrap.top { gap: 12px; }
  .brand { gap: 6px; font-size: 17px; }
  .top nav { gap: 14px; font-size: 13px; }
  .top nav a { gap: 5px; }
}
`;

const AGENT_ICON = '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="10.5" width="20" height="15" rx="5"/><path d="M16 10.5V6.2M3.5 16v4M28.5 16v4M12 15.8l3 2.4-3 2.4M17.5 20.8h3.5"/><circle cx="16" cy="5" r="1.2"/></svg>';
const GITHUB_ICON = '<svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M16 0C7.16 0 0 7.16 0 16C0 23.08 4.58 29.06 10.94 31.18C11.74 31.32 12.04 30.84 12.04 30.42C12.04 30.04 12.02 28.78 12.02 27.44C8 28.18 6.96 26.46 6.64 25.56C6.46 25.1 5.68 23.68 5 23.3C4.44 23 3.64 22.26 4.98 22.24C6.24 22.22 7.14 23.4 7.44 23.88C8.88 26.3 11.18 25.62 12.1 25.2C12.24 24.16 12.66 23.46 13.12 23.06C9.56 22.66 5.84 21.28 5.84 15.16C5.84 13.42 6.46 11.98 7.48 10.86C7.32 10.46 6.76 8.82 7.64 6.62C7.64 6.62 8.98 6.2 12.04 8.26C13.32 7.9 14.68 7.72 16.04 7.72C17.4 7.72 18.76 7.9 20.04 8.26C23.1 6.18 24.44 6.62 24.44 6.62C25.32 8.82 24.76 10.46 24.6 10.86C25.62 11.98 26.24 13.4 26.24 15.16C26.24 21.3 22.5 22.66 18.94 23.06C19.52 23.56 20.02 24.52 20.02 26.02C20.02 28.16 20 29.88 20 30.42C20 30.84 20.3 31.34 21.1 31.18C27.42 29.06 32 23.06 32 16C32 7.16 24.84 0 16 0V0Z" fill="currentColor"/></svg>';

const FOOTER_LINKS = [
  ["/", "Home"], ["/security", "Security"], ["/how-it-works", "How it works"], ["/guides", "Guides"], ["/articles", "Articles"], ["/faq", "FAQ"],
  ["/self-hosting", "Self-hosting"], ["/privacy", "Privacy"], ["/terms", "Terms"], ["/changelog", "Changelog"],
] as const;

function wrap(cfg: SiteConfig, head: string, main: string): string {
  const base = esc(cfg.publicBaseUrl);
  const dot = '<span aria-hidden="true">·</span>';
  const footer = [
    "<span>PairMyBot</span>",
    "<span>MIT license</span>",
    ...FOOTER_LINKS.map(([href, label]) => `<a href="${href}">${label}</a>`),
    `<a href="${base}/agent.md">agent.md</a>`,
    `<a href="${base}/llms.txt">llms.txt</a>`,
    '<a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer">GitHub</a>',
  ].join(`${dot}\n    `);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
${head}
<style>${CSS}</style>
</head>
<body>
<header class="wrap top">
  <a class="brand" href="/"><img src="/assets/favicon.png" width="24" height="24" alt="">PairMyBot</a>
  <nav aria-label="Links">
    <a href="${base}/agent.md">${AGENT_ICON}agent.md</a>
    <a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer">${GITHUB_ICON}GitHub</a>
  </nav>
</header>

<main class="wrap">
${main.trim()}
</main>

<footer>
  <div class="wrap">
    ${footer}
  </div>
</footer>
</body>
</html>
`;
}

export function layout(page: Page, cfg: SiteConfig, main: string): string {
  return wrap(cfg, pageHead(page, cfg), main);
}

/** No canonical and no structured data: this is not a page of its own. */
export function renderNotFound(cfg: SiteConfig): string {
  const title = "Page not found";
  const head = headTags(cfg, { title, documentTitle: `${title} | PairMyBot`, description: "This PairMyBot URL does not exist." });
  return wrap(cfg, head, `<article>
  <h1>${title}</h1>
  <p class="lede">That URL is not a PairMyBot page. Start from the <a href="/">homepage</a>, the <a href="/guides">setup guides</a>, or <a href="${esc(cfg.publicBaseUrl)}/agent.md">agent.md</a>.</p>
</article>`);
}
