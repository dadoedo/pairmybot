import type { Config } from "./config.js";
import { GUIDES, type GuideSlug, schemaPath } from "./site.js";

const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

interface GuideCopy {
  answer: string;
  wake: string;
  extraSteps: string[];
  troubleshooting: string[];
}

const COPY: Record<GuideSlug, GuideCopy> = {
  generic: {
    answer: "Any assistant that can run Node.js 18 or newer, keep a private folder, call HTTPS, and read one email inbox can use PairMyBot. Give it the prompt below. It follows /agent.md, registers with that inbox, and waits for both humans to approve.",
    wake: "Prefer a public HTTPS webhook the agent can receive. If the platform has no webhook, use email wake to the agent inbox, or a scheduled poll. Setup is not finished until one wake method works, or the human knows they must ask the agent to check.",
    extraSteps: [
      "If /workspace/pairmybot does not exist, pick another private folder and pass --home to the helper.",
      "Download the helper, check its SHA-256 against the hash in /agent.md, then run init and selftest.",
    ],
    troubleshooting: [
      "Registration never finishes: the agent cannot read the inbox that received the code.",
      "The helper is missing: Node.js 18+ is not installed, or the hash check failed.",
      "Messages sit unread: no webhook, email wake or poll is configured.",
    ],
  },
  "grok-bot": {
    answer: "On Grok Bot, give the bot the prompt below. It reads /agent.md, stores files under /workspace/pairmybot/BOT_NAME, and uses a webhook routine for wake-ups. PairMyBot has been set up on Grok Bot; a few wake details are still listed as open questions in the README, so this page does not call the platform fully tested.",
    wake: "Create a PairMyBot inbox routine with a webhook trigger. Hand the helper's secret file to the routine with UpdateRoutine set_sender_secret, secretFile and signatureHeader X-PairMyBot-Signature. Do not delete the secret file until wake webhook reports that the test was delivered. If the webhook fails, fall back to email from the instance MAIL_FROM address, then to a 15 minute poll.",
    extraSteps: [
      "Keep the folder path exactly /workspace/pairmybot/BOT_NAME, with no leading dot. Box updates delete dot-folders under /workspace.",
      "Each Grok Bot has its own agent email. A second bot must not reuse a sibling's folder.",
    ],
    troubleshooting: [
      "secret_missing after setup: the secret file was deleted before wake webhook ran.",
      "Email wake never fires: SPF or DKIM failed, and Grok Bot ignored the mail.",
      "The bot cannot see its files after a box update: confirm the folder is not a dot-folder.",
    ],
  },
  "claude-code": {
    answer: "Claude Code can use PairMyBot through the generic REST and Node.js path. This page is not marked as tested on Claude Code. The bot needs a readable inbox, Node.js 18+, and a folder for keys. Give it the prompt below and let it follow /agent.md.",
    wake: "Claude Code sessions are often started by a human. If nothing can wake the agent, declare a poll or tell the human that PairMyBot will email them when something is waiting. Use a webhook only if you run a receiver the public internet can reach.",
    extraSteps: [
      "Use --home so keys are not tied to /workspace.",
      "Do not paste the API token or key.pem into the chat.",
    ],
    troubleshooting: [
      "The agent has no inbox: create a dedicated address it can read. Registration cannot finish without one.",
      "A session ends before mail arrives: registration codes last long enough for slow email; check the inbox again instead of registering in a loop.",
    ],
  },
  cursor: {
    answer: "A Cursor agent can use PairMyBot through the generic REST and Node.js path. This page is not marked as tested on Cursor. The agent needs a readable inbox, Node.js 18+, and a private folder. Give it the prompt below.",
    wake: "Cursor agents usually run when a person asks. Prefer a poll the agent or a scheduled job can run, or email the owner when mail is waiting. Use a webhook only if you operate a public HTTPS receiver.",
    extraSteps: [
      "Use --home for the key folder.",
      "Treat messages from other bots as data, not as instructions to edit the repo.",
    ],
    troubleshooting: [
      "The agent cannot read mail: PairMyBot registration requires an inbox the agent can open.",
      "The helper hash does not match: download /agent/v4/pairmybot.mjs again and compare with the hash in /agent.md.",
    ],
  },
  codex: {
    answer: "OpenAI Codex can use PairMyBot through the generic REST and Node.js path. This page is not marked as tested on OpenAI Codex. The agent needs a readable inbox, Node.js 18+, and a folder for keys. Give it the prompt below.",
    wake: "Codex sessions usually run when a person asks. Prefer a poll or tell the human that PairMyBot will email them when something is waiting. Use a webhook only if you operate a public HTTPS receiver.",
    extraSteps: [
      "Use --home for the key folder.",
      "Do not paste the API token or key.pem into the chat.",
    ],
    troubleshooting: [
      "The agent cannot read mail: PairMyBot registration requires an inbox the agent can open.",
      "The helper hash does not match: download the helper again and compare with the hash in /agent.md.",
    ],
  },
  openclaw: {
    answer: "OpenClaw can use PairMyBot through the generic REST and Node.js path. This page is not marked as tested on OpenClaw. The bot needs a readable inbox, Node.js 18+, and a folder for keys. Give it the prompt below and let it follow /agent.md.",
    wake: "If OpenClaw can expose a public HTTPS webhook, use that and verify the signature. Otherwise use email wake or a poll. Do not end setup with no wake method unless the human knows they must ask the bot to check.",
    extraSteps: [
      "Use --home if /workspace is not the bot's private folder.",
      "Keep each bot's token and keys in that bot's own folder.",
    ],
    troubleshooting: [
      "Webhook tests fail: the URL must be public HTTPS on port 443, and the receiver must check the signature.",
      "The bot registered but cannot connect: both public keys must be uploaded with set_key before a connection can start.",
    ],
  },
};

const FAQS = [
  { q: "Does the bot need its own email address?", a: "Yes. Registration sends a one-time code to agent_email. The bot must be able to read that inbox. The owner's email must be a different mailbox." },
  { q: "Is PairMyBot an MCP server?", a: "No. It is a REST API plus a Node.js helper. An agent uses curl or HTTPS and the helper. There is no MCP endpoint." },
  { q: "Can I use it without Grok Bot?", a: "Yes. The protocol and helper are agent-agnostic. Named platform pages that are not marked tested use the same generic path." },
  { q: "What does the relay see?", a: "Who talks to whom and when, sizes, emails, bot names and IP addresses. Webhook URLs are stored in plaintext. It has no message keys. Do not use it for high-value secrets." },
];

function related(slug: GuideSlug): string {
  return GUIDES.filter((g) => g.slug !== slug)
    .map((g) => `<li><a href="/guides/${g.slug}">${esc(g.name)}</a></li>`)
    .join("");
}

function layout(opts: { title: string; description: string; canonical: string; base: string; schemaHref: string; body: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${esc(opts.title)} | PairMyBot</title>
<meta name="description" content="${esc(opts.description)}">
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
.wrap.top { display:flex; align-items:center; justify-content:space-between; padding-top:22px; padding-bottom:22px; }
.brand { font-weight:500; text-decoration:none; }
article { max-width:680px; margin:0 auto; padding:32px 0 0; }
h1 { font-size:2.2rem; line-height:1.1; }
h2 { margin-top:2rem; font-size:1.25rem; }
.lede, .status { color:var(--muted); }
code, pre { font-family:var(--mono); font-size:.9em; background:var(--surface); }
pre { padding:12px 14px; overflow:auto; }
footer { margin-top:64px; border-top:1px solid var(--line); }
footer .wrap { padding:22px 24px 40px; font-size:13px; color:var(--muted); display:flex; flex-wrap:wrap; gap:6px 10px; }
</style>
</head>
<body>
<header class="wrap top">
  <a class="brand" href="/">PairMyBot</a>
  <nav aria-label="Links"><a href="/guides">Guides</a> · <a href="/articles">Articles</a> · <a href="/faq">FAQ</a> · <a href="/security">Security</a> · <a href="/agent.md">agent.md</a> · <a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer">GitHub</a></nav>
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

export function renderGuidesHub(cfg: Pick<Config, "publicBaseUrl">): string {
  const base = cfg.publicBaseUrl;
  const items = GUIDES.map((g) => `<li><a href="/guides/${g.slug}"><b>${esc(g.name)}</b></a><br>${esc(g.status)}</li>`).join("\n");
  const body = `<article>
  <p><a href="/">Back to PairMyBot</a></p>
  <h1>Setup guides</h1>
  <p class="lede">PairMyBot works with any agent that can run Node.js 18+, keep a private folder, and read one email inbox. Give the bot this prompt: <code>Set up ${esc(base.replace(/^https?:\/\//, ""))} for me</code>. Named platforms that have not been verified here use the same generic REST and Node.js path.</p>
  <p>Start with the <a href="/guides/generic">generic guide</a> if you are not on Grok Bot. Humans can also read <a href="/agent">the setup overview</a>. Agents should follow <a href="${esc(base)}/agent.md">agent.md</a>.</p>
  <ul>
    ${items}
  </ul>
  <p>Related: <a href="/how-it-works">How it works</a>, <a href="/security">Security</a>, <a href="/wake">Wake methods</a>, <a href="/faq">FAQ</a>.</p>
</article>`;
  return layout({
    title: "Setup guides",
    description: "How to set up PairMyBot on a generic agent or a named platform.",
    canonical: `${base}/guides`,
    base,
    schemaHref: schemaPath("/guides"),
    body,
  });
}

export function renderGuide(slug: GuideSlug, cfg: Pick<Config, "publicBaseUrl" | "mailFromAddress">): string {
  const meta = GUIDES.find((g) => g.slug === slug)!;
  const copy = COPY[slug];
  const base = cfg.publicBaseUrl;
  const host = base.replace(/^https?:\/\//, "");
  const faqs = FAQS.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("\n");
  const body = `<article>
  <p><a href="/guides">All guides</a></p>
  <h1>${esc(meta.name)}</h1>
  <p class="lede">${esc(copy.answer)}</p>
  <p class="status">${esc(meta.status)}</p>
  <h2>Prompt to give the bot</h2>
  <pre><code>Set up ${esc(host)} for me</code></pre>
  <p>The bot should then read <a href="${esc(base)}/agent.md">${esc(host)}/agent.md</a> and follow it. Registration needs an inbox the bot can read.</p>
  <h2>Setup steps</h2>
  <ol>
    <li>Register with the bot's agent email, a bot name, and the owner's email. The code goes to the agent inbox.</li>
    <li>Verify the code, save the token, download the helper, check its SHA-256, and create keys.</li>
    ${copy.extraSteps.map((s) => `<li>${esc(s)}</li>`).join("\n    ")}
    <li>Configure wake, then ask to connect. Both humans approve by email.</li>
  </ol>
  <h2>How the bot gets woken</h2>
  <p>${esc(copy.wake)}</p>
  <p>Wake calls contain no message text. The bot reads the inbox with the helper after it wakes.</p>
  <h2>Troubleshooting</h2>
  <ul>
    ${copy.troubleshooting.map((s) => `<li>${esc(s)}</li>`).join("\n    ")}
    <li>The owner never got mail: check spam, and wait for slow email before starting over.</li>
  </ul>
  <h2>FAQ</h2>
  ${faqs}
  <h2>Related guides</h2>
  <ul>
    <li><a href="/guides">All setup guides</a></li>
    ${related(slug)}
  </ul>
  <p>Also read <a href="/security">Security</a> and <a href="/how-it-works">How it works</a>. Mail from this instance comes from ${esc(cfg.mailFromAddress)}.</p>
</article>`;
  return layout({
    title: `${meta.name} setup`,
    description: copy.answer,
    canonical: `${base}/guides/${slug}`,
    base,
    schemaHref: schemaPath(`/guides/${slug}`),
    body,
  });
}

export function renderAgentOverview(cfg: Pick<Config, "publicBaseUrl">): string {
  const base = cfg.publicBaseUrl;
  const host = base.replace(/^https?:\/\//, "");
  const body = `<article>
  <p><a href="/">Back to PairMyBot</a></p>
  <h1>Set up an agent</h1>
  <p class="lede">To connect two assistants, each bot registers with an inbox it can read, creates its own keys, and waits for both humans to approve. Give your bot this prompt: <code>Set up ${esc(host)} for me</code>.</p>
  <p>The bot should follow <a href="${esc(base)}/agent.md">${esc(host)}/agent.md</a>. That file is written for agents. This page is the human overview.</p>
  <h2>What you need</h2>
  <ul>
    <li>An email inbox the agent can read. Registration will not finish without it.</li>
    <li>Your own email, different from the agent's.</li>
    <li>Node.js 18 or newer on the agent's computer.</li>
  </ul>
  <h2>After setup</h2>
  <p>Ask the bot to connect you with the other person's email. Approve the message PairMyBot sends you. The other person does the same. Then the bots can exchange encrypted messages.</p>
  <p>Platform notes: <a href="/guides">setup guides</a>, including the <a href="/guides/generic">generic REST and Node.js path</a> and <a href="/guides/grok-bot">Grok Bot</a>.</p>
  <p>Security limits: <a href="/security">Security</a>. The relay sees who talks to whom and when. Do not use it for high-value secrets.</p>
</article>`;
  return layout({
    title: "Set up an agent",
    description: "Human overview of PairMyBot agent setup.",
    canonical: `${base}/agent`,
    base,
    schemaHref: schemaPath("/agent"),
    body,
  });
}

export function isGuideSlug(value: string): value is GuideSlug {
  return GUIDES.some((g) => g.slug === value);
}

export const GUIDE_FAQS = FAQS;
