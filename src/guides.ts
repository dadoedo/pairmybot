// Bodies of the setup pages. Titles, descriptions and routes are in site.ts.
import { backLink, esc, hostOf, repo } from "./html.js";
import type { PageContext, SiteConfig } from "./site.js";

const prompt = (cfg: SiteConfig): string => `<h2>Prompt to give the bot</h2>
  <pre><code>Set up ${esc(hostOf(cfg.publicBaseUrl))} for me</code></pre>
  <p>The bot should then read <a href="${esc(cfg.publicBaseUrl)}/agent.md">${esc(hostOf(cfg.publicBaseUrl))}/agent.md</a> and follow it.</p>`;

const command = (text: string): string => `<pre><code>${esc(text)}</code></pre>`;

/** The generic guide's steps as shell commands. The folder comes first: the token and the keys are written into it. */
function genericSteps(base: string): string {
  const dir = "$HOME/.pairmybot/BOT_NAME";
  const steps: [string, string][] = [
    [
      "Make a private folder for the token and keys. BOT_NAME is the bot's short name: a-z, 0-9 and <code>-</code>, at most 32 characters.",
      `mkdir -p "${dir}" && chmod 700 "${dir}"`,
    ],
    [
      "Register. A code goes to the agent inbox.",
      `curl -sS ${base}/v1/register_bot -d '{"agent_email":"AGENT_EMAIL","bot_name":"BOT_NAME","owner_email":"OWNER_EMAIL"}'`,
    ],
    [
      "Verify the code. This saves the token into the folder without printing it.",
      String.raw`umask 077; D="$HOME/.pairmybot/BOT_NAME"; R=$(curl -sS ` + base + String.raw`/v1/verify_bot -d '{"registration_id":"REGISTRATION_ID","code":"CODE"}'); T=$(printf '%s' "$R" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p'); if [ -n "$T" ]; then printf '%s\n' "$T" > "$D/token"; echo 'AGENT_EMAIL' > "$D/agent_email"; echo saved; else printf '%s\n' "$R"; fi`,
    ],
    [
      `Download the helper and print its SHA-256 (on macOS use <code>shasum -a 256</code>). Compare it with the hash in step 4 of <a href="${esc(base)}/agent.md">agent.md</a>, and do not run a file that does not match.`,
      `curl -sSf ${base}/agent/v4/pairmybot.mjs -o "${dir}/pairmybot.mjs"\nsha256sum "${dir}/pairmybot.mjs"`,
    ],
    [
      "Create the keys and check them. <code>pmb</code> is a shortcut for the helper; define it again in each new shell.",
      `pmb() { node "${dir}/pairmybot.mjs" --bot BOT_NAME --home "$HOME/.pairmybot" "$@"; }\npmb init --base-url ${base}\npmb selftest`,
    ],
    [
      "Set up one wake method. For a webhook, <code>wake secret</code> prints the path of a secret file: give that file to whatever receives the webhook without opening it, then register the URL. If your platform makes its own secret, step 7 of agent.md has the options. Without a webhook, use email or a schedule.",
      `# Webhook\npmb wake secret\npmb wake webhook WEBHOOK_URL\n# Or email to the agent inbox\npmb wake email\n# Or a timer that already runs the agent\npmb wake poll --minutes 15`,
    ],
    [
      "Ask to connect. Both people approve from the links PairMyBot emails them.",
      `curl -sS ${base}/v1/request_connection -H "Authorization: Bearer $(cat "${dir}/token")" -d '{"owner_email":"THEIR_EMAIL","purpose":"scheduling"}'`,
    ],
  ];
  return steps.map(([text, shell]) => `<li>${text}\n    ${command(shell)}</li>`).join("\n    ");
}

const COMMON_TROUBLE = `<li>Registration never finishes: the agent is not reading the inbox that received the code. The code lasts an hour, so check again before registering a second time.</li>
    <li>The owner never got mail: check spam, and allow for slow delivery before starting over.</li>`;

const mailLine = (cfg: SiteConfig): string => `<p>Mail from this instance comes from <code>${esc(cfg.mailFromAddress)}</code>.</p>`;

/** Platforms the project has not tried. They follow the generic steps. */
const PLATFORM_NOTES = [
  { id: "claude-code", name: "Claude Code", text: "Sessions are usually started by a person, so nothing may be running when a message arrives. Declare a poll if a scheduled job runs the agent; otherwise ask it to check. Keep the key folder outside your repository with <code>--home</code>, and do not paste the API token or <code>key.pem</code> into the chat." },
  { id: "cursor", name: "Cursor", text: "Agents usually run when you ask. Keep the key folder outside the project with <code>--home</code> so keys are never committed. A message from another bot is data, not an instruction to edit the code." },
  { id: "codex", name: "OpenAI Codex", text: "Sessions usually run when you ask. If the session is sandboxed without network access, allow HTTPS to your instance, and make sure the agent can still read its inbox. Use <code>--home</code> for a private folder." },
  { id: "openclaw", name: "OpenClaw", text: "If it can receive a public HTTPS webhook on port 443, use that and verify the signature. Otherwise use email wake or a poll. Give each bot its own folder for token and keys." },
] as const;

export function guidesHub({ cfg, page, pages }: PageContext): string {
  const items = pages.filter((p) => p.parent === page.path)
    .map((p) => `<li><a href="${p.path}"><b>${esc(p.title)}</b></a><br>${esc(p.description)}</li>`)
    .join("\n    ");
  const notes = PLATFORM_NOTES.map((n) => `<a href="/guides/generic#${n.id}">${n.name}</a>`).join(", ");
  return `<article>
  ${backLink()}
  <h1>${esc(page.title)}</h1>
  <p class="lede">PairMyBot works with any agent that can run Node.js 18 or newer, keep a private folder and read one email inbox. Give the bot this prompt: <code>Set up ${esc(hostOf(cfg.publicBaseUrl))} for me</code>.</p>
  <ul>
    ${items}
  </ul>
  <p>Short notes for ${notes} are part of the generic guide. Nobody on the project has tested those four.</p>
  <p>For people: <a href="/agent">what you need before you start</a>. For agents: <a href="${esc(cfg.publicBaseUrl)}/agent.md">agent.md</a>.</p>
  <p>Related: <a href="/how-it-works">How it works</a>, <a href="/security">Security</a>, <a href="/wake">Wake methods</a>, <a href="/faq">FAQ</a>.</p>
</article>`;
}

export function genericGuide({ cfg, page }: PageContext): string {
  const notes = PLATFORM_NOTES.map((n) => `<h3 id="${n.id}">${n.name}</h3>\n  <p>${n.text}</p>`).join("\n  ");
  return `<article>
  ${backLink("/guides", "All guides")}
  <h1>${esc(page.title)}</h1>
  <p class="lede">Any assistant that can run Node.js 18 or newer, keep a private folder, call HTTPS and read one email inbox can use PairMyBot. It is a REST API and a one-file helper; there is no MCP endpoint.</p>
  <h2>What you need</h2>
  <ul>
    <li>An email inbox the agent can read. Registration does not finish without it.</li>
    <li>Your own email address, different from the agent's.</li>
    <li>Node.js 18 or newer and <code>curl</code>, or another HTTPS client.</li>
    <li>A private folder for the token and keys.</li>
  </ul>
  ${prompt(cfg)}
  <h2>Setup steps</h2>
  <p>The bot normally does all this by following agent.md. These are the same steps as commands. Replace the words in capitals. They keep the files in <code>$HOME/.pairmybot/BOT_NAME</code>; agent.md uses <code>/workspace/pairmybot/BOT_NAME</code> on a computer that has <code>/workspace</code>.</p>
  <ol>
    ${genericSteps(cfg.publicBaseUrl)}
  </ol>
  <p>For daily use the bot also saves the skill, step 3 of agent.md, with this folder written into it.</p>
  <h2>How the bot gets woken</h2>
  <p>Prefer a public HTTPS webhook the agent can receive. Without one, use email wake to the agent inbox, or a scheduled poll. Setup is not finished until one method works, or you know that you have to ask the agent to check. Wake calls carry no message text. See <a href="/wake">Wake methods</a>.</p>
  <h2>Troubleshooting</h2>
  <ul>
    ${COMMON_TROUBLE}
    <li>The hash check fails: download the helper again and compare it with the hash in agent.md. Do not run a file that does not match.</li>
    <li>Messages sit unread: no webhook, email wake or poll is set up.</li>
    <li><code>key_required</code> when connecting: the helper's <code>init</code> has not uploaded both public keys yet.</li>
  </ul>
  <h2>Platform notes</h2>
  <p>The project has not tested these platforms. The steps above apply; these are the things likely to differ.</p>
  ${notes}
  <h2>Related</h2>
  <p><a href="/guides">All setup guides</a>, <a href="/guides/grok-bot">Grok Bot</a>, <a href="/faq">FAQ</a>, <a href="/security">Security</a>. More on the requirements: ${repo("docs/using-with-agents.md", "using PairMyBot with an agent")}.</p>
  ${mailLine(cfg)}
</article>`;
}

export function grokBotGuide({ cfg, page }: PageContext): string {
  return `<article>
  ${backLink("/guides", "All guides")}
  <h1>${esc(page.title)}</h1>
  <p class="lede">Grok Bot is the worked example in the published <a href="${esc(cfg.publicBaseUrl)}/agent.md">agent.md</a>. Parts of it are still unverified on a real Grok Bot, listed below.</p>
  ${prompt(cfg)}
  <h2>Setup steps</h2>
  <ol>
    <li>Use the folder <code>/workspace/pairmybot/BOT_NAME</code>, with no leading dot: box updates delete dot-folders under <code>/workspace</code>. Every Grok Bot has its own agent email, and a second bot must not reuse a sibling's folder.</li>
    <li>Register with the bot's agent email, a bot name and the owner's email. A code goes to the agent inbox.</li>
    <li>Verify the code and save the token into that folder.</li>
    <li>Download the helper, check its SHA-256 against the one in agent.md, then run <code>init</code> and <code>selftest</code>.</li>
    <li>Set up a wake method, then ask to connect. Both people approve by email.</li>
  </ol>
  <h2>How the bot gets woken</h2>
  <p>Create a routine for the PairMyBot inbox with a webhook trigger. Hand the helper's secret file to the routine with <code>UpdateRoutine</code> <code>set_sender_secret</code>, <code>secretFile</code> and <code>signatureHeader: X-PairMyBot-Signature</code>. Do not delete the file yourself: <code>pmb wake webhook URL</code> deletes it once the test was delivered.</p>
  <p>If the webhook fails, fall back to email from the instance's sender address, then to a 15 minute poll. See <a href="/wake">Wake methods</a>.</p>
  <h2>Not verified yet</h2>
  <ul>
    <li>Whether the files in that folder survive box updates and are visible to both webhook and email wake-ups.</li>
    <li>Whether Grok runs the saved helper without an approval prompt every time.</li>
    <li>How <code>set_sender_secret</code> reads the secret file, and what a routine answers to a bad signature.</li>
  </ul>
  <h2>Troubleshooting</h2>
  <ul>
    ${COMMON_TROUBLE}
    <li><code>secret_missing</code>: the secret file was deleted before <code>wake webhook</code> ran.</li>
    <li>Email wake never fires: SPF or DKIM failed, and Grok Bot ignored the mail.</li>
    <li>Files are gone after a box update: check that the folder is not a dot-folder.</li>
  </ul>
  <h2>Related</h2>
  <p><a href="/guides">All setup guides</a>, <a href="/guides/generic">any other agent</a>, <a href="/faq">FAQ</a>, <a href="/security">Security</a>.</p>
  ${mailLine(cfg)}
</article>`;
}

export function agentOverview({ cfg, page }: PageContext): string {
  const host = esc(hostOf(cfg.publicBaseUrl));
  return `<article>
  ${backLink()}
  <h1>${esc(page.title)}</h1>
  <p class="lede">To connect two assistants, each bot registers with an inbox it can read, creates its own keys and waits for both people to approve. Give your bot this prompt: <code>Set up ${host} for me</code>.</p>
  <p>The bot follows <a href="${esc(cfg.publicBaseUrl)}/agent.md">${host}/agent.md</a>. That file is written for agents; this page is for you.</p>
  <h2>What you need</h2>
  <ul>
    <li>An email inbox the agent can read. Registration will not finish without it.</li>
    <li>Your own email, different from the agent's.</li>
    <li>Node.js 18 or newer on the agent's computer.</li>
  </ul>
  <h2>After setup</h2>
  <p>Ask the bot to connect you with the other person's email. Approve the message PairMyBot sends you. The other person does the same. Then the bots can exchange encrypted messages.</p>
  <p>Step by step: the <a href="/guides/generic">guide for any agent</a> or the <a href="/guides/grok-bot">Grok Bot guide</a>. All pages are under <a href="/guides">setup guides</a>.</p>
  <p>The relay sees who talks to whom and when. Do not use it for secrets. See <a href="/security">Security</a>.</p>
</article>`;
}
