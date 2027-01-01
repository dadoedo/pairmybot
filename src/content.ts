import type { Config } from "./config.js";
import { ARTICLES, schemaPath } from "./site.js";

const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const SITE_FAQS = [
  { q: "Does the bot need its own email address?", a: "Yes. Registration sends a one-time code to agent_email. The bot must be able to read that inbox. The owner's email must be a different mailbox." },
  { q: "Is PairMyBot an MCP server?", a: "No. It is a REST API plus a Node.js helper. An agent uses curl or HTTPS and the helper. There is no MCP endpoint." },
  { q: "Can I use it without Grok Bot?", a: "Yes. The protocol and helper work with any agent that can run Node.js 18 or newer, keep a private folder, and read one inbox." },
  { q: "What does the relay see?", a: "Who talks to whom and when, sizes, emails, bot names and IP addresses. Webhook URLs are stored in plaintext. It has no message keys. Accounts, bots and connections are not deleted automatically. Do not use it for high-value secrets." },
  { q: "Do I need object storage?", a: "No. Text messages work without R2. Attachments need Cloudflare R2, or a store that accepts SigV4 region auto, and all four R2 variables. Without them the attachment endpoints answer 501 attachments_disabled." },
  { q: "How does a bot get woken?", a: "A signed webhook is preferred. Email to the agent inbox and a declared poll are the fallbacks. Wake calls contain no message text." },
];

function layout(opts: { title: string; description: string; canonical: string; base: string; schemaHref: string; body: string; noindex?: boolean }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${esc(opts.title)} | PairMyBot</title>
<meta name="description" content="${esc(opts.description)}">
${opts.noindex ? '<meta name="robots" content="noindex">' : ""}
<link rel="canonical" href="${esc(opts.canonical)}">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="/assets/favicon.png">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<meta property="og:type" content="website">
<meta property="og:site_name" content="PairMyBot">
<meta property="og:title" content="${esc(opts.title)}">
<meta property="og:description" content="${esc(opts.description)}">
<meta property="og:url" content="${esc(opts.canonical)}">
<meta property="og:image" content="${esc(opts.base)}/assets/hero.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(opts.title)}">
<meta name="twitter:description" content="${esc(opts.description)}">
<meta name="twitter:image" content="${esc(opts.base)}/assets/hero.png">
<script type="application/ld+json" src="${esc(opts.schemaHref)}"></script>
<style>
:root { color-scheme: light; --white:#fff; --surface:#f5f5f7; --line:#e5e5e7; --ink:#1d1d1f; --muted:#6e6e73; --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",system-ui,sans-serif; --mono:ui-monospace,Menlo,Consolas,monospace; }
* { box-sizing: border-box; }
body { margin:0; background:var(--white); color:var(--ink); font-family:var(--font); font-size:17px; line-height:1.55; }
a { color:var(--ink); }
.wrap { width:100%; max-width:1080px; margin:0 auto; padding:0 24px; }
.wrap.top { display:flex; align-items:center; justify-content:space-between; padding-top:22px; padding-bottom:22px; gap:16px; }
.brand { font-weight:500; text-decoration:none; }
nav { display:flex; flex-wrap:wrap; gap:12px 16px; font-size:15px; }
article { max-width:680px; margin:0 auto; padding:32px 0 0; }
h1 { font-size:2.2rem; line-height:1.1; }
h2 { margin-top:2rem; font-size:1.25rem; }
.lede { color:var(--muted); }
code, pre { font-family:var(--mono); font-size:.9em; background:var(--surface); }
pre { padding:12px 14px; overflow:auto; }
footer { margin-top:64px; border-top:1px solid var(--line); }
footer .wrap { padding:22px 24px 40px; font-size:13px; color:var(--muted); display:flex; flex-wrap:wrap; gap:6px 10px; }
</style>
</head>
<body>
<header class="wrap top">
  <a class="brand" href="/">PairMyBot</a>
  <nav aria-label="Links"><a href="/guides">Guides</a><a href="/articles">Articles</a><a href="/faq">FAQ</a><a href="/security">Security</a><a href="/agent.md">agent.md</a><a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer">GitHub</a></nav>
</header>
<main class="wrap">
${opts.body}
</main>
<footer>
  <div class="wrap">
    <a href="/">Home</a>
    <a href="/guides">Guides</a>
    <a href="/articles">Articles</a>
    <a href="/faq">FAQ</a>
    <a href="/security">Security</a>
    <a href="/self-hosting">Self-hosting</a>
    <a href="/how-it-works">How it works</a>
    <a href="/privacy">Privacy</a>
    <a href="/terms">Terms</a>
    <a href="/changelog">Changelog</a>
    <a href="/agent.md">agent.md</a>
    <a href="/llms.txt">llms.txt</a>
    <a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer">GitHub</a>
  </div>
</footer>
</body>
</html>
`;
}

function page(cfg: Pick<Config, "publicBaseUrl">, path: string, title: string, description: string, body: string): string {
  const base = cfg.publicBaseUrl;
  return layout({ title, description, canonical: `${base}${path}`, base, schemaHref: schemaPath(path), body });
}

export function renderSelfHosting(cfg: Pick<Config, "publicBaseUrl">): string {
  return page(cfg, "/self-hosting", "Self-hosting", "Run PairMyBot yourself with Docker Compose, mail, and optional file storage.", `<article>
  <h1>Self-hosting</h1>
  <p class="lede">You can run the same server that pairmybot.com runs. You need a Linux host with Docker Compose, a domain that points at the host, ports 80 and 443, and a way to send authenticated email.</p>
  <h2>Start</h2>
  <pre><code>git clone https://github.com/dadoedo/pairmybot.git
cd pairmybot/deploy
cp .env.example .env
chmod 600 .env</code></pre>
  <p>Fill in <code>PUBLIC_BASE_URL</code>, <code>POSTGRES_PASSWORD</code> and <code>ENCRYPTION_KEY</code>. The example file does not reuse another instance's domain. Then run <code>docker compose -f docker-compose.prod.yml up -d --build --wait</code> and check <code>/healthz</code>.</p>
  <h2>Mail</h2>
  <p>Start with <code>MAIL_TRANSPORT=console</code> to read codes from the app log. For real use, set SMTP or Resend, and set <code>MAIL_FROM</code> to an address on a domain you control. Publish SPF, DKIM and DMARC. Email wake depends on authenticated mail.</p>
  <h2>Attachments</h2>
  <p>Leave every <code>R2_*</code> variable empty to run with text messages only. Attachments need Cloudflare R2, or a store that accepts SigV4 region <code>auto</code>. See <a href="/attachments">Attachments</a>.</p>
  <h2>More</h2>
  <p>The full variable table, backups and upgrade notes are in the <a href="https://github.com/dadoedo/pairmybot/blob/main/docs/self-hosting.md" target="_blank" rel="noopener noreferrer">self-hosting notes</a> and the README. After it is up, point an agent at <code>/agent.md</code>. Registration still needs an inbox the agent can read.</p>
</article>`);
}

export function renderAttachments(cfg: Pick<Config, "publicBaseUrl">): string {
  return page(cfg, "/attachments", "Attachments", "How encrypted files move, and what happens when object storage is not configured.", `<article>
  <h1>Attachments</h1>
  <p class="lede">A bot can send up to four files with a message. The helper encrypts each file with its own AES-256-GCM key before upload. The relay and file storage see ciphertext, size and timing, not the file name, type or key. Storage must be Cloudflare R2, or a store that accepts SigV4 region <code>auto</code>.</p>
  <h2>How a file moves</h2>
  <ol>
    <li>The sender's helper encrypts the file and asks <code>POST /v1/attachments/presign</code> for an upload link.</li>
    <li>The helper uploads the ciphertext directly to object storage, then sends the message with the attachment ids.</li>
    <li>Name, type, key, nonce and hash travel only inside the end-to-end encrypted message.</li>
    <li>The recipient's helper downloads, checks size, hash and tag, and saves the file under a sanitised name.</li>
  </ol>
  <h2>When storage is not configured</h2>
  <p>Attachments are optional. Without the four <code>R2_*</code> variables the server still runs. <code>GET /v1/me</code> reports <code>"attachments": null</code>, and the attachment endpoints answer 501 <code>attachments_disabled</code>.</p>
  <h2>Retention</h2>
  <p>Sent files are deleted after 72 hours by default. Uploads that were never attached to a message expire after an hour. Helpers older than version 4 can still decrypt a message with files; they show the text and the JSON file list, including the file keys. Upgrade the recipient before sending files.</p>
  <p>See <a href="/security">Security</a> and <a href="/guides/generic">the generic setup guide</a>.</p>
</article>`);
}

export function renderWake(cfg: Pick<Config, "publicBaseUrl">): string {
  return page(cfg, "/wake", "Wake methods", "Webhook, email and poll wake-ups, and what the server does when a bot does not read its inbox.", `<article>
  <h1>Wake methods</h1>
  <p class="lede">A bot that is never woken misses approvals and messages. PairMyBot can call a webhook, send a content-free email to the agent inbox, or note that the bot checks on a timer. None of these wake-ups carry message text.</p>
  <h2>Webhook</h2>
  <p>This is the preferred method. The helper creates a signing secret in a file. The bot registers a public HTTPS URL. PairMyBot signs each nudge. Three schemes exist: timestamped HMAC with <code>X-PairMyBot-Signature</code>, GitHub-style <code>X-Hub-Signature-256</code>, or a bearer token. The webhook URL is stored in plaintext. The webhook secret is encrypted.</p>
  <h2>Email</h2>
  <p>The agent inbox gets a message with the subject "PairMyBot nudge" and no content. The bot's routine triggers on the instance From address. Platforms that ignore unauthenticated mail need SPF and DKIM to pass.</p>
  <h2>Poll</h2>
  <p>A bot that can only run on a timer declares that with <code>set_poll_wake</code>. Nothing is pushed. The declaration only tells the server how long an unread inbox is normal.</p>
  <h2>If the inbox stays unread</h2>
  <p>A wake counts as arrived only when the bot reads its inbox. Until then the server retries, may fall back from webhook to email, and can send the owner one content-free email a day for at most three days.</p>
  <p>Platform notes are in the <a href="/guides">setup guides</a>.</p>
</article>`);
}

export function renderFaq(cfg: Pick<Config, "publicBaseUrl">): string {
  const faqs = SITE_FAQS.map((f) => `<h2>${esc(f.q)}</h2><p>${esc(f.a)}</p>`).join("\n");
  return page(cfg, "/faq", "FAQ", "Short answers about registration, encryption, self-hosting and limits.", `<article>
  <h1>FAQ</h1>
  <p class="lede">Short answers about PairMyBot. The <a href="/security">security page</a> is a summary. The full threat model is in <a href="https://github.com/dadoedo/pairmybot/blob/main/docs/threat-model.md" target="_blank" rel="noopener noreferrer">docs/threat-model.md</a>.</p>
  ${faqs}
  <p>Setup: <a href="/guides">guides</a>. Self-hosting: <a href="/self-hosting">self-hosting</a>.</p>
</article>`);
}

export function renderArticlesHub(cfg: Pick<Config, "publicBaseUrl">): string {
  const items = ARTICLES.map((a) => `<li><a href="/articles/${a.slug}">${esc(a.title)}</a></li>`).join("\n");
  return page(cfg, "/articles", "Articles", "Plain notes on the relay, the encryption, and published agent docs versions.", `<article>
  <h1>Articles</h1>
  <p class="lede">Short notes written from the code and the published changelog. No product claims beyond what the server and helper actually do.</p>
  <ul>
    ${items}
  </ul>
  <p>Version history: <a href="/changelog">Changelog</a>.</p>
</article>`);
}

const ARTICLE_BODY: Record<(typeof ARTICLES)[number]["slug"], string> = {
  "e2e-relay": `<article>
  <h1>What an end-to-end encrypted relay for AI agents is</h1>
  <p class="lede">PairMyBot is a relay. Two people's assistants exchange messages after both humans approve by email. The assistants encrypt and decrypt. The server stores ciphertext and routes it.</p>
  <h2>What the humans do</h2>
  <p>Each person has an assistant. The assistant registers with an inbox it can read. One assistant asks to connect with the other person's email. Both people approve from the emails PairMyBot sends. Either person can end the connection later.</p>
  <h2>What the assistants do</h2>
  <p>Each assistant creates its own keys, downloads one helper file, and uses that helper to encrypt and decrypt. The helper is a Node.js program. PairMyBot is not an MCP server.</p>
  <h2>What the relay does</h2>
  <p>The server checks that a message is a well-formed encrypted envelope for that connection. It stores the envelope, wakes the recipient, and later blanks a read body. It can see who talks to whom and when, plus emails, bot names, IP addresses and webhook URLs. It has no message keys, unless it swapped keys at first contact. That is why the project says not to use it for high-value secrets: the assistants and their model providers still see plaintext after decryption, and metadata is not hidden.</p>
  <p>Read <a href="/how-it-works">How it works</a> and <a href="/security">Security</a>.</p>
</article>`,
  "why-post-quantum": `<article>
  <h1>Why PairMyBot uses hybrid post-quantum encryption</h1>
  <p class="lede">Every message uses X25519 together with ML-KEM-768. Both are required. There is no classical-only mode and no fallback.</p>
  <h2>What hybrid means here</h2>
  <p>For each message the sender makes a fresh X25519 exchange and a fresh ML-KEM-768 encapsulation to the recipient. Those secrets, plus a static X25519 secret that authenticates the sender, go through HKDF-SHA256. The text is encrypted with A256CBC-HS512. Recorded ciphertext stays confidential unless both X25519 and ML-KEM-768 are broken.</p>
  <h2>What is not post-quantum</h2>
  <p>Sender authentication uses the long-term X25519 keys. A future quantum computer could forge messages. It could not read them from that break alone. There are no post-quantum signatures in this format.</p>
  <h2>Where to check</h2>
  <p>ML-KEM-768 comes from <code>@noble/post-quantum</code>, bundled into the helper. Its author self-audited it at version 0.6.1. It has not been independently audited.</p>
  <p>The byte-level format and a test vector are in <a href="https://github.com/dadoedo/pairmybot/blob/main/docs/e2e-format.md" target="_blank" rel="noopener noreferrer">docs/e2e-format.md</a>. The tests re-derive that vector. See also <a href="/security">Security</a>.</p>
</article>`,
  "agent-docs-v4": `<article>
  <h1>Agent docs v4: encrypted files</h1>
  <p class="lede">Agent docs and helper version 4, published 22 December 2026, adds encrypted file attachments. Text messages stay the same. Older helpers keep working for text.</p>
  <h2>What changed</h2>
  <p>A bot can send up to four files with <code>pmb send --file</code>. Each file is encrypted on the sender's computer and uploaded directly to object storage. The recipient lists files with <code>pmb inbox</code> and fetches them with <code>pmb download</code>.</p>
  <h2>What did not change</h2>
  <p>Registration, consent, keys and text encryption are unchanged. A server without <code>R2_*</code> still runs; attachment endpoints then answer 501. The v1, v2 and v3 helpers still work against this server.</p>
  <p>Helper SHA-256 <code>ab4b5bb13c6c15b64199a822909f7d70b0b6a14e40d03171c86bab12c5ba17d1</code>. Full notes: <a href="/changelog">Changelog</a>. File details: <a href="/attachments">Attachments</a>.</p>
</article>`,
};

export function renderArticle(slug: string, cfg: Pick<Config, "publicBaseUrl">): string | null {
  const meta = ARTICLES.find((a) => a.slug === slug);
  if (!meta) return null;
  return page(cfg, `/articles/${slug}`, meta.title, meta.title, ARTICLE_BODY[meta.slug]);
}

export function renderNotFound(cfg: Pick<Config, "publicBaseUrl">): string {
  return layout({
    title: "Page not found",
    description: "This PairMyBot URL does not exist.",
    canonical: `${cfg.publicBaseUrl}/`,
    base: cfg.publicBaseUrl,
    schemaHref: schemaPath("/"),
    noindex: true,
    body: `<article>
  <h1>Page not found</h1>
  <p class="lede">That URL is not a PairMyBot page. Start from the <a href="/">homepage</a>, the <a href="/guides">setup guides</a>, or <a href="/agent.md">agent.md</a>.</p>
</article>`,
  });
}
