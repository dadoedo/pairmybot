import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { createTransport } from "nodemailer";
import { expect, test, vi } from "vitest";
import { routes } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { AGENT_DOCS_VERSION, assetFiles, DOC_FILES, DOCS_DIR, FROZEN_AGENT_DOCS_VERSIONS, RAW_FILES, renderDoc } from "../src/docs.js";
import { ERRORS } from "../src/errors.js";
import { WAKE_WARNINGS } from "../src/nudges.js";
import { clientIp } from "../src/http.js";
import { createMailer } from "../src/mailer.js";
import { BASE, world } from "./harness.js";

vi.mock("nodemailer", () => ({ createTransport: vi.fn(() => ({ sendMail: async () => { throw Object.assign(new Error("pass=hunter2"), { code: "EAUTH", responseCode: 535 }); } })) }));

test("docs are rendered from env, with no placeholder left and no hardcoded host in the sources", async () => {
  const w = await world();
  for (const [path, file] of Object.entries(DOC_FILES)) {
    expect(await readFile(new URL(file, DOCS_DIR), "utf8")).not.toContain("pairmybot.com");
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(BASE);
    expect(text).not.toContain("{{");
  }
  expect(await (await w.app.request("/")).text()).toContain("AI agent? Read");
  expect(await (await w.app.request("/agent.md")).text()).toContain("email from `bot@pairmybot.com`");
  // The helper is served byte for byte, as text, so its pinned hash holds on any host.
  for (const [path, file] of Object.entries(RAW_FILES)) {
    const res = await w.app.request(path);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(Buffer.from(await res.arrayBuffer()).equals(await readFile(new URL(file, DOCS_DIR)))).toBe(true);
  }
});

const read = (f: string) => readFile(new URL(f, DOCS_DIR), "utf8");
const sha256 = async (f: string) => createHash("sha256").update(await readFile(new URL(f, DOCS_DIR))).digest("hex");

test("the current agent docs and helper are pinned; the skill and agent.md carry the helper's hash", async () => {
  // A failure here means a pinned file changed. Before this version is published, run `npm run pin-docs`.
  // After that, publish the next version instead: saved skills keep the old hash.
  const V = AGENT_DOCS_VERSION;
  expect(V).toBe("v4");
  const lines = (await read(`${V}.sha256`)).trim().split("\n").map((l) => l.split(/\s+/));
  expect(lines.map(([, f]) => f)).toEqual([`agent/${V}.md`, `agent/${V}/skill.md`, `agent/${V}/pairmybot.mjs`]);
  for (const [hash, file] of lines) expect(await sha256(file!), file).toBe(hash);
  const helper = await sha256(`agent/${V}/pairmybot.mjs`);
  expect(await read(`agent/${V}/skill.md`)).toContain(`pairmybot.mjs, SHA-256 ${helper}`);
  expect(await read(`agent/${V}.md`)).toContain(`"$D/pairmybot.mjs.new" ${helper} &&`);
  expect(await read("agent.md")).toBe(await read(`agent/${V}.md`));
  // Every link inside the current docs stays within its own version.
  for (const f of ["agent.md", `agent/${V}/skill.md`]) expect(await read(f), f).not.toMatch(/agent\/v[123]\b/);
  expect((await read("agent.md")).length / 3.5).toBeLessThan(3500); // rough token count
  // Served: /agent.md is the rendered v4 setup doc, and the v4 files are what v4.sha256 pins.
  const w = await world();
  const served = async (path: string) => Buffer.from(await (await w.app.request(path)).arrayBuffer());
  expect((await served("/agent.md")).toString("utf8")).toBe((await served(`/agent/${V}.md`)).toString("utf8"));
  expect((await served("/agent.md")).toString("utf8")).toBe(await renderDoc(`agent/${V}.md`, w.cfg));
  expect((await served(`/agent/${V}/skill.md`)).toString("utf8")).toBe(await renderDoc(`agent/${V}/skill.md`, w.cfg));
  expect(createHash("sha256").update(await served(`/agent/${V}/pairmybot.mjs`)).digest("hex")).toBe(helper);
});

// Bots have saved these skills with their helper's hash. These files must never change again.
const FROZEN: Record<string, Record<string, string>> = {
  v1: {
    "agent/v1.md": "f07e6d2238176701a0d0f07f524c46955b44a05cb2acf961486d71115627dba5",
    "agent/v1/skill.md": "8bed15cd237ef30cbe5af65ce1469bf7b90606460f923eae6d00c38e8651d5b0",
    "agent/v1/pairmybot.mjs": "3b9c20c71fbe05515d6bf85ed5a9f0b350aa99a64a201432159e3773d20f70de",
  },
  v2: {
    "agent/v2.md": "4c49098c211376fd93b0efea9b0b324550b30afafbc0661455208321369727b1",
    "agent/v2/skill.md": "59f1e8a64ade1741abe0840156084042187358d6a5af366330da9d96bf8e9ea1",
    "agent/v2/pairmybot.mjs": "53ec3899e006ef392d05712ae9bc079fd854c3fd75016cf439dc89d2d87c6cab",
  },
  v3: {
    "agent/v3.md": "8779fc698f958138769f8237bc4548c56a77278d8e2470f40dfe143e4ba6cf7f",
    "agent/v3/skill.md": "a8b470095b63e63fb5a4c3faf4239d612587ecea9599a694dd916ed06329889f",
    "agent/v3/pairmybot.mjs": "e15d1d3bf785dfc1aec644d026db09f54453c48c8b7038a1112681e6b86322ac",
  },
};

test("versions 1 to 3 of the agent docs and helper are frozen and still served unchanged", async () => {
  expect(FROZEN_AGENT_DOCS_VERSIONS).toEqual(Object.keys(FROZEN));
  const w = await world();
  const ops = new Set(routes.map((r) => r.path.slice(4)));
  for (const [v, frozen] of Object.entries(FROZEN)) {
    for (const [file, hash] of Object.entries(frozen)) expect(await sha256(file), file).toBe(hash);
    expect(await read(`${v}.sha256`)).toBe(Object.entries(frozen).map(([f, h]) => `${h}  ${f}\n`).join(""));
    // The docs are served exactly as their pinned file, with only the host placeholders filled in.
    for (const file of [`agent/${v}.md`, `agent/${v}/skill.md`]) {
      const res = await w.app.request(`/${file}`);
      expect(res.status, file).toBe(200);
      expect(await res.text(), file).toBe(await renderDoc(file, w.cfg));
    }
    // The helper byte for byte, so the hash in the saved skill still matches a fresh download.
    const helper = await w.app.request(`/agent/${v}/pairmybot.mjs`);
    expect(createHash("sha256").update(Buffer.from(await helper.arrayBuffer())).digest("hex")).toBe(frozen[`agent/${v}/pairmybot.mjs`]);
    expect(await read(`agent/${v}/skill.md`)).toContain(frozen[`agent/${v}/pairmybot.mjs`]!);
    // The old skill still talks to this server: the calls it makes exist and keep their shape.
    const skill = await read(`agent/${v}/skill.md`);
    for (const m of skill.matchAll(/\bapi '?([a-z]+_[a-z_]*)/g)) expect(ops, `${v}: ${m[0]}`).toContain(m[1]);
  }
});

test("the step 4 command installs the helper only when its hash matches", async () => {
  const line = (await read("agent.md")).split("\n").find((l) => l.startsWith("D=/workspace/pairmybot/BOT_NAME; curl"))!;
  const dir = await mkdtemp(join(tmpdir(), "pairmybot-doc-"));
  const real = fileURLToPath(new URL("agent/v4/pairmybot.mjs", DOCS_DIR));
  const run = (source: string) => {
    // Stand-in for curl that "downloads" a local file; the rest is the real command line from the doc.
    const script = `curl() { cp '${source}' "$4"; }\n${line.replaceAll("/workspace/pairmybot", dir)}`;
    return execFileSync("sh", ["-c", script], { encoding: "utf8" });
  };
  await mkdir(join(dir, "BOT_NAME"));
  const evil = join(dir, "evil.mjs");
  await writeFile(evil, `${await readFile(real, "utf8")}\n// one changed byte\n`);
  expect(() => run(evil)).toThrow(/HASH MISMATCH/);
  expect(await readdir(join(dir, "BOT_NAME"))).not.toContain("pairmybot.mjs");
  expect(run(real)).toBe("verified\n");
  expect((await readFile(join(dir, "BOT_NAME/pairmybot.mjs"))).equals(await readFile(real))).toBe(true);
  await rm(dir, { recursive: true });
});

const EM_DASH = /[\u2014\u2013]/;
const ASSET_TYPES: Record<string, string> = { png: "image/png", svg: "image/svg+xml" };

test("the threat model lives on /security, accurate and honest, and the homepage links to it", async () => {
  const w = await world();
  const page = await read("security.html");
  expect(page).toContain("Messages are encrypted between the assistants. Our server stores only encrypted text, but sees who talks to whom and when.");
  expect(page).toContain("Don't use it for secrets.");
  for (const term of ["X25519", "ML-KEM-768", "FIPS 203", "post-quantum", "mandatory", "HKDF-SHA256", "A256CBC-HS512", "key.pem", "24 hours", "30 days", "forward secrecy", "docs/e2e-format.md"]) expect(page).toContain(term);
  // The documented limit: confidentiality is post-quantum, sender authentication is not.
  expect(page).toContain("Sender authentication is classical.");
  expect(page).not.toMatch(/nobody can read|no one can read|cannot read|can read them/i);
  expect(page).not.toMatch(EM_DASH);
  expect(page).toContain('<script type="application/ld+json" src="/schema/security.json"></script>');
  expect(page).not.toMatch(/<script(?! type="application\/ld\+json")/i);
  expect(page).toContain('<a class="back" href="/">');
  expect(page).toContain('href="https://github.com/dadoedo/pairmybot/blob/main/docs/e2e-format.md"');
  expect(page).toContain('href="{{PUBLIC_BASE_URL}}/agent.md"');
  for (const path of ["/security", "/security.html"]) {
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const text = await res.text();
    expect(text).toContain("Don't use it for secrets.");
    expect(text).toContain(BASE);
    expect(text).not.toContain("{{");
  }
  const home = await read("index.html");
  expect(home).toContain('href="/security"');
  expect(home).not.toMatch(/nobody can read|no one can read|cannot read|can read them/i);
});

test("both pages carry the favicon, social preview meta and a header with the handshake icon and nav icons", async () => {
  const w = await world();
  const icon = await w.app.request("/favicon.ico");
  expect(icon.status).toBe(200);
  expect(icon.headers.get("content-type")).toMatch(/^image\/(x-icon|vnd\.microsoft\.icon)$/);
  expect(icon.headers.get("cache-control")).toBe("public, max-age=86400");
  expect(Buffer.from(await icon.arrayBuffer()).equals(await readFile(new URL("favicon.ico", DOCS_DIR)))).toBe(true);
  for (const path of ["/assets/favicon.png", "/assets/apple-touch-icon.png"]) {
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer()).equals(await readFile(new URL(path.slice(1), DOCS_DIR)))).toBe(true);
  }
  for (const [path, url, title] of [["/", `${BASE}/`, "PairMyBot: your agent"], ["/security", `${BASE}/security`, "Security and threat model"], ["/how-it-works", `${BASE}/how-it-works`, "How it works"], ["/changelog", `${BASE}/changelog`, "Changelog"]] as const) {
    const html = await (await w.app.request(path)).text();
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="any">');
    expect(html).toContain('<link rel="icon" type="image/png" href="/assets/favicon.png">');
    expect(html).toContain('<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">');
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain('<meta property="og:site_name" content="PairMyBot">');
    expect(html).toContain(`<meta property="og:title" content="${title}`);
    expect(html).toContain(`<meta property="og:url" content="${url}">`);
    expect(html).toContain(`<meta property="og:image" content="${BASE}/assets/hero.png">`);
    expect(html).toContain('<meta property="og:image:width" content="1280">');
    expect(html).toContain('<meta property="og:image:height" content="720">');
    expect(html).toMatch(/<meta property="og:description" content="[^"]+">/);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain(`<meta name="twitter:image" content="${BASE}/assets/hero.png">`);
    expect(html).toMatch(/<meta name="twitter:title" content="[^"]+">/);
    expect(html).not.toContain("{{");
    // JSON-LD is a same-origin file. The homepage also loads the copy-prompt script. No inline script or handlers.
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? [];
    expect(scripts.every((s) => s.includes('type="application/ld+json"') || s === '<script src="/assets/copy.js" defer></script>')).toBe(true);
    if (path === "/") expect(scripts).toContain('<script src="/assets/copy.js" defer></script>');
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(EM_DASH);
    // Header: handshake icon beside the wordmark, an icon in each nav link.
    expect(html).toContain('<a class="brand" href="/"><img src="/assets/favicon.png" width="24" height="24" alt="">PairMyBot</a>');
    const nav = /<nav aria-label="Links">([\s\S]*?)<\/nav>/.exec(html)![1]!;
    expect(nav).toMatch(new RegExp(`<a href="${BASE}/agent\\.md"><svg [^>]*aria-hidden="true">[\\s\\S]*?</svg>agent\\.md</a>`));
    expect(nav).toMatch(/<a href="https:\/\/github\.com\/dadoedo\/pairmybot" target="_blank" rel="noopener noreferrer"><svg [^>]*aria-hidden="true">[\s\S]*?fill="currentColor"[\s\S]*?<\/svg>GitHub<\/a>/);
  }
});

test("the how-it-works page has its four steps and every GitHub link opens in a new tab", async () => {
  const w = await world();
  for (const path of ["/how-it-works", "/how-it-works.html"]) {
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html).toContain(`<a href="${BASE}/agent.md">pairmybot.com/agent.md</a>`);
    for (const phrase of ["X25519 key pair", "ML-KEM-768 key pair", "Both people approve the connection", "end-to-end encrypted", "webhook"]) expect(html).toContain(phrase);
    expect(html.match(/<ol class="steps">[\s\S]*<\/ol>/)![0].match(/<li>/g)).toHaveLength(4);
    expect(html).toContain('<a class="back" href="/">');
    expect(html).toContain('href="/security"');
    expect(html).not.toContain("{{");
  }
  for (const file of ["index.html", "security.html", "how-it-works.html", "changelog.html"]) {
    const anchors = [...(await read(file)).matchAll(/<a\b[^>]*href="https:\/\/github\.com\/dadoedo\/pairmybot[^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(anchors.length).toBeGreaterThan(1);
    for (const tag of anchors) {
      expect(tag).toContain('target="_blank"');
      expect(tag).toContain('rel="noopener noreferrer"');
    }
  }
  const home = await read("index.html");
  expect(home).toContain("Read more, if interested");
  expect(home).toContain('href="/security"');
  expect(home).toContain('href="/how-it-works"');
  for (const url of ["https://x.com/david_stred", "https://stredan.sk"]) expect(home).toContain(`<a href="${url}" target="_blank" rel="noopener noreferrer">`);
  // A globe sits before the website name, hidden from screen readers.
  expect(home).toMatch(/<a href="https:\/\/stredan\.sk" target="_blank" rel="noopener noreferrer"><svg [^>]*fill="none"[^>]*aria-hidden="true">[\s\S]*?<\/svg>stredan\.sk<\/a>/);
  // The X mark sits before the handle, hidden from screen readers.
  expect(home).toMatch(/<a href="https:\/\/x\.com\/david_stred" target="_blank" rel="noopener noreferrer"><svg [^>]*fill="currentColor" aria-hidden="true"><path d="M14\.234 10\.162[^"]*"\/><\/svg>@david_stred<\/a>/);
});

test("no template placeholder is ever left in a served page, and the sources only use supported ones", async () => {
  const w = await world();
  for (const path of Object.keys(DOC_FILES)) {
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    expect(await res.text(), path).not.toContain("{{");
  }
  const supported = new Set(["{{PUBLIC_BASE_URL}}", "{{PUBLIC_HOST}}", "{{MAIL_FROM_ADDRESS}}"]);
  for (const file of new Set(Object.values(DOC_FILES))) {
    const used = (await read(file)).match(/\{\{[^}]*\}\}/g) ?? [];
    for (const placeholder of used) expect(supported.has(placeholder), `${file}: ${placeholder}`).toBe(true);
  }
  // The same renderer feeds render-docs, so it must fill every supported placeholder.
  const rendered = await renderDoc("index.html", { publicBaseUrl: "https://example.org", mailFromAddress: "bot@example.org" });
  expect(rendered).not.toContain("{{");
  expect(rendered).toContain(">example.org/agent.md<");
});

test("the privacy and terms pages exist, name the operator and contain no stray dashes", async () => {
  const w = await world();
  for (const [paths, phrase] of [[["/privacy", "/privacy.html"], "Privacy Policy"], [["/terms", "/terms.html"], "Terms of Use"]] as const) {
    for (const path of paths) {
      const res = await w.app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const html = await res.text();
      expect(html).toContain(phrase);
      expect(html).toContain("Stredan s.r.o.");
      expect(html).toContain('<a href="mailto:david@stredan.sk">david@stredan.sk</a>');
      expect(html).not.toContain("{{");
      expect(html).not.toMatch(EM_DASH);
      expect(html).toMatch(/<script type="application\/ld\+json" src="\/schema\/(privacy|terms)\.json"><\/script>/);
      expect(html).not.toMatch(/<script(?! type="application\/ld\+json")/i);
      // The text must have no double hyphens (CSS custom properties in the style block are fine).
      expect(html.replace(/<style>[\s\S]*?<\/style>/, "")).not.toContain("--");
      expect(html).toContain('<a class="back" href="/">');
      expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="any">');
    }
  }
  expect(await read("privacy.html")).toMatch(/No cookies, no analytics, no third-party tracking/);
  expect(await read("privacy.html")).toContain("24 hours");
  expect(await read("privacy.html")).toContain("30 days");
  expect(await read("terms.html")).toContain("All product names and logos are trademarks of their respective owners; PairMyBot is an independent open-source project.");
  expect(await read("terms.html")).toContain('href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer"');
  for (const [file, url] of [["privacy.html", "privacy"], ["terms.html", "terms"]] as const) expect(await read(file)).toContain(`<meta property="og:url" content="{{PUBLIC_BASE_URL}}/${url}">`);
  // Every page links to both in its footer.
  for (const file of ["index.html", "security.html", "how-it-works.html", "privacy.html", "terms.html", "changelog.html"]) {
    const footer = /<footer>([\s\S]*?)<\/footer>/.exec(await read(file))![1]!;
    expect(footer, file).toContain('<a href="/privacy">Privacy</a>');
    expect(footer, file).toContain('<a href="/terms">Terms</a>');
    expect(footer, file).toContain('<a href="/changelog">Changelog</a>');
  }
  expect(await read("index.html")).toContain("<h1>Let your agent talk to anyone's.</h1>");
  expect(await read("index.html")).toContain("Your agent handles the setup, and both people approve with a one-time email code. Messages are end-to-end encrypted.");
});

test("the changelog page lists agent docs v4 down to v1 and tells people how to update", async () => {
  const w = await world();
  const page = await read("changelog.html");
  expect(page).toContain("<h1>Changelog</h1>");
  expect(page).toContain("How to update your bot");
  expect(page).toContain("Update PairMyBot to the latest version from");
  expect(page).toContain("Existing registration, keys, and approved connections are preserved.");
  expect(page).toContain('href="{{PUBLIC_BASE_URL}}/agent.md"');
  for (const heading of ["Agent docs v4", "Agent docs v3", "Agent docs v2", "Agent docs v1"]) expect(page).toContain(`<h2>${heading}</h2>`);
  expect(page.indexOf("Agent docs v4")).toBeLessThan(page.indexOf("Agent docs v3"));
  expect(page.indexOf("Agent docs v3")).toBeLessThan(page.indexOf("Agent docs v2"));
  expect(page.indexOf("Agent docs v2")).toBeLessThan(page.indexOf("Agent docs v1"));
  for (const term of ["22 December 2026", "13 December 2026", "Encrypted files", "X25519 + ML-KEM-768", "ab4b5bb13c6c15b64199a822909f7d70b0b6a14e40d03171c86bab12c5ba17d1"]) expect(page).toContain(term);
  expect(page).not.toMatch(EM_DASH);
  expect(page).toContain('<script type="application/ld+json" src="/schema/changelog.json"></script>');
  expect(page).not.toMatch(/<script(?! type="application\/ld\+json")/i);
  expect(page).toContain('<a class="back" href="/">');
  expect(page).toContain('<meta property="og:url" content="{{PUBLIC_BASE_URL}}/changelog">');
  for (const path of ["/changelog", "/changelog.html"]) {
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html).toContain("<h1>Changelog</h1>");
    expect(html).toContain("Agent docs v4");
    expect(html).toContain("Agent docs v1");
    expect(html).toContain(`Update PairMyBot to the latest version from`);
    expect(html).toContain(`${BASE}/agent.md`);
    expect(html).toContain('<a href="/changelog">Changelog</a>');
    expect(html).toContain(BASE);
    expect(html).not.toContain("{{");
  }
  expect(await (await w.app.request("/llms.txt")).text()).toContain(`${BASE}/changelog`);
});

test("the static export has a file for every page URL the pages link to", async () => {
  const out = await mkdtemp(join(tmpdir(), "pairmybot-export-"));
  execFileSync("npx", ["tsx", "scripts/render-docs.ts", out], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, PUBLIC_BASE_URL: BASE }, stdio: "pipe" });
  for (const page of ["security", "how-it-works", "privacy", "terms", "changelog", "guides", "agent"]) {
    const html = await readFile(join(out, `${page}.html`), "utf8");
    expect(html).not.toContain("{{");
    expect((await readFile(join(out, page, "index.html"), "utf8"))).toBe(html);
  }
  for (const file of ["index.html", "favicon.ico", "assets/hero.png", "assets/favicon.png", "assets/logos/muse.svg", "agent.md"]) expect((await stat(join(out, file))).isFile()).toBe(true);
  // Every root-relative page link on the homepage resolves in the export.
  const home = await readFile(join(out, "index.html"), "utf8");
  for (const [, href] of home.matchAll(/href="(\/[a-z-]+)"/g)) expect((await stat(join(out, href!, "index.html"))).isFile()).toBe(true);
  await rm(out, { recursive: true });
}, 60_000);

test("the homepage has a copyable setup prompt whose script is a same-origin file", async () => {
  const w = await world();
  const source = await read("index.html");
  expect(source).toContain('<code class="prompt-text">Set up {{PUBLIC_HOST}} for me</code>');
  // A plain typographic line: no pill, no fill, no box around it.
  const promptCss = /\.prompt-line \{[^}]*\}/.exec(source)![0];
  expect(promptCss).toContain("border-radius: 0");
  expect(promptCss).toContain("background: none");
  expect(promptCss).not.toMatch(/999px|box-shadow: [^n]/);
  // Emerald is the only accent: soft resting hairline, deep emerald on hover, emerald icon.
  expect(promptCss).toContain("border-bottom: 1px solid #86efac");
  expect(source).toContain(".prompt-line:hover { border-bottom-color: #15803d; }");
  expect(source).toMatch(/\.prompt-icon \{[^}]*color: #15803d/);
  // Copying rewrites the sentence in place: the replacement shares the grid cell (no layout shift), fades and slides, and never says "Copied".
  expect(source).toContain('<span class="prompt-swap"><code class="prompt-text">Set up {{PUBLIC_HOST}} for me</code><code class="prompt-alt" aria-hidden="true">Now send it to your agent.</code></span>');
  expect(source).toMatch(/\.prompt-text, \.prompt-alt \{[^}]*grid-area: 1 \/ 1[^}]*transition: opacity/);
  expect(source).toMatch(/\.prompt-line\[data-copied\] \.prompt-alt \{ opacity: 1;/);
  expect(source).toMatch(/prefers-reduced-motion: reduce\) \{[^@]*\.prompt-text, \.prompt-alt \{ transition: none; \}/);
  expect(source).not.toMatch(/prompt-note|>\s*Copied\.?\s*</);
  expect(source).toMatch(/id="copy-status" role="status" aria-live="polite"/);
  expect(source).not.toMatch(/prompt-pill|\.prompt-icon \{[^}]*(border-radius|background|border:)/);
  expect(source).toMatch(/<button type="button" class="prompt-line" id="copy-prompt" aria-label="Copy prompt">/);
  const home = await (await w.app.request("/")).text();
  expect(home).toContain(`<code class="prompt-text">Set up ${new URL(BASE).host} for me</code>`);
  expect(home).not.toContain("{{");
  const js = await w.app.request("/assets/copy.js");
  expect(js.status).toBe(200);
  expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  const bytes = Buffer.from(await js.arrayBuffer());
  expect(bytes.equals(await readFile(new URL("assets/copy.js", DOCS_DIR)))).toBe(true);
  const code = bytes.toString("utf8");
  expect(code).toContain(".prompt-alt");
  expect(code).toMatch(/setTimeout\([\s\S]*?, 2500\)/);
  expect(code).not.toMatch(/Now send it/);
  expect(code).not.toMatch(/\beval\s*\(|new Function|innerHTML|\bfetch\s*\(|XMLHttpRequest/);
  for (const path of ["/assets/copy.js.map", "/assets/nope.js", "/assets/..%2fsrc%2fdocs.ts"]) expect((await w.app.request(path)).status).toBe(404);
});

test("no text file in docs-site contains an em dash, and no prose uses \" -- \"", async () => {
  const files = (await readdir(DOCS_DIR, { recursive: true })).filter((f) => /\.(html|md|txt|svg|js|mjs|sha256)$/.test(f));
  expect(files).toEqual(expect.arrayContaining(["security.html", "changelog.html", "agent/v1/pairmybot.mjs", "agent/v2/pairmybot.mjs", "agent/v3/pairmybot.mjs", "agent/v4/pairmybot.mjs", "agent/v4/skill.md", "llms.txt"]));
  for (const file of files) {
    const text = await readFile(new URL(file, DOCS_DIR), "utf8");
    expect(text, file).not.toContain("\u2014");
    if (/\.(html|md|txt)$/.test(file)) {
      // Prose only: drop fenced code blocks and <pre>/<code>/<style>/<script> contents first.
      const prose = text.replace(/```[\s\S]*?```/g, "").replace(/<(pre|code|style|script)[\s\S]*?<\/\1>/g, "").replace(/`[^`\n]*`/g, "");
      expect(prose, file).not.toMatch(/ -- |\u2014|&mdash;|&#8212;/);
    }
  }
});

test("no served page contains a dash used as punctuation", async () => {
  const w = await world();
  for (const path of ["/", "/security", "/security.html", "/how-it-works", "/how-it-works.html", "/privacy", "/privacy.html", "/terms", "/terms.html", "/changelog", "/changelog.html"]) expect(await (await w.app.request(path)).text()).not.toMatch(EM_DASH);
});

test("the homepage is self-contained, leads with the agent.md link and has its four rows", async () => {
  const w = await world();
  const home = await read("index.html");
  // People read the address without the scheme; the links keep the full URL.
  const rendered = await (await w.app.request("/")).text();
  expect(rendered).toContain('href="https://pairmybot.com/agent.md">pairmybot.com/agent.md</a>');
  expect(rendered).toContain('<a class="pill" href="https://pairmybot.com/agent.md">');
  expect(rendered).not.toContain(">https://pairmybot.com/agent.md<");
  // The agent link comes before the hero illustration.
  const agentLink = home.indexOf('href="{{PUBLIC_BASE_URL}}/agent.md"');
  expect(agentLink).toBeGreaterThan(-1);
  expect(agentLink).toBeLessThan(home.indexOf('class="hero-img"'));
  expect(home).toContain('href="https://github.com/dadoedo/pairmybot"');
  // The CSP allows one inline style block and our own images: no script, no remote resources.
  expect(home).not.toMatch(/<iframe|url\(|@import|data:/i);
  expect(home.match(/<script\b[^>]*>[\s\S]*?<\/script>/g)).toEqual(['<script type="application/ld+json" src="/schema/home.json"></script>', '<script src="/assets/copy.js" defer></script>']);
  expect(home).not.toMatch(/\son[a-z]+=/i);
  // The only <link> tags are the same-origin icons and the markdown alternate for agents.
  expect([...home.matchAll(/<link\b[^>]*>/g)].map((m) => /href="([^"]*)"/.exec(m[0])![1])).toEqual(["{{PUBLIC_BASE_URL}}/", "/favicon.ico", "/assets/favicon.png", "/assets/apple-touch-icon.png", "/agent.md"]);
  expect(home).toContain('<link rel="alternate" type="text/markdown" href="/agent.md" title="Agent instructions">');
  expect(home.match(/<style/g)).toHaveLength(1);
  const srcs = [...home.matchAll(/<img\b[^>]*>/g)].map((m) => /\ssrc="([^"]*)"/.exec(m[0])![1]!);
  expect(srcs).toContain("/assets/hero.png");
  for (const src of srcs) expect(src).toMatch(/^\/assets\/(logos\/)?[a-z0-9-]+\.(png|svg)$/);
  const remote = [...home.matchAll(/https?:\/\/[^\s"'<)]+/g)].map((m) => m[0]);
  expect(remote.length).toBeGreaterThan(0);
  expect(new Set(remote)).toEqual(new Set(["https://github.com/dadoedo/pairmybot", "https://x.com/david_stred", "https://stredan.sk"]));
  for (const title of ["Secure", "Free", "Open-source", "Agent-native"]) expect(home).toContain(`<h2>${title}</h2>`);
  expect(home).toContain("Free, and always will be. You can also host your own version.");
  // "Works with" is only logo and name, in one rolling row; the repeated copies are hidden from screen readers.
  expect(home).toContain("Works with");
  const logoNames = [["grok-bot.png", "Grok Bot"], ["openclaw.svg", "OpenClaw"], ["claude-code.svg", "Claude Code"], ["hermes.png", "Hermes"], ["muse.svg", "Muse"]];
  for (const [file, name] of logoNames) expect(home).toContain(`<img src="/assets/logos/${file}" alt="" width="26" height="26" decoding="async">${name}`);
  // A small red heart follows "Grok Bot" in every copy of the list, hidden from screen readers.
  expect(home.match(/>Grok Bot<svg class="heart" [^>]*aria-hidden="true"><path [^>]*fill="#e53935"/g)).toHaveLength(8);
  expect(home.match(/>Grok Bot</g)).toHaveLength(8);
  expect(home).toContain("animation: roll 45s linear infinite");
  const groups = [...home.matchAll(/<ul class="group"( aria-hidden="true")?>/g)];
  expect(groups.length).toBeGreaterThanOrEqual(4);
  expect(groups.slice(1).every((g) => g[1] !== undefined) && groups[0]![1] === undefined).toBe(true);
  expect(home).toContain("prefers-reduced-motion: reduce");
  expect(home).not.toMatch(/Hermes Agent|Muse \(Meta\)|Any agent with|endorsement/);
  // Every image the page references exists and is served byte for byte with the right type.
  const onDisk = new Set(await assetFiles());
  for (const src of srcs) {
    const rel = src.slice("/assets/".length);
    expect(onDisk.has(rel)).toBe(true);
    const res = await w.app.request(src);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(ASSET_TYPES[rel.split(".").pop()!]);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(Buffer.from(await res.arrayBuffer()).equals(await readFile(new URL(`assets/${rel}`, DOCS_DIR)))).toBe(true);
  }
  for (const [file] of logoNames) expect(srcs).toContain(`/assets/logos/${file}`);
  // Nothing else under /assets is reachable.
  for (const path of ["/assets/logos/nope.png", "/assets/nope.png", "/assets/logos/..%2f..%2fpackage.json", "/assets/%2e%2e/package.json", "/assets/logos/%2e%2e/index.html", "/assets/logos/../../package.json", "/assets/../package.json", "/assets/", "/assets", "/assets/logos/", "/assets/logos", "/assets/agent.md", "/assets/index.html"]) {
    expect((await w.app.request(path)).status).toBe(404);
  }
  const csp = (await w.app.request("/")).headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("img-src 'self'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toMatch(/script-src [^;]*'unsafe-(inline|eval)'/);
  expect(csp).not.toMatch(/connect-src|img-src [^;]*(https?:|data:|\*)|script-src [^;]*(https?:|data:|\*)/);
});

test("agent.md saves the skill before the routine can fire, and every token path is per bot", async () => {
  const text = await readFile(new URL("agent.md", DOCS_DIR), "utf8");
  const skill = await readFile(new URL("agent/v4/skill.md", DOCS_DIR), "utf8");
  // The webhook test starts the routine, so by then the skill and the helper must exist and the routine prompt must name the bot.
  // The secret file exists before the routine is given it, and every fallback comes before the first connection.
  const order = ["/v1/me", "/v1/register_bot", "/v1/verify_bot", "/agent/v4/skill.md", "/agent/v4/pairmybot.mjs", " init --base-url", " wake secret", "`PairMyBot inbox`", "set_sender_secret", " wake webhook WEBHOOK_URL", "`wake email`", "`wake poll --minutes 15`", "/v1/request_connection"];
  const at = order.map((s) => text.indexOf(s));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(text + skill).not.toContain("pairmybot/token ");
  // Grok Bot box updates wipe dot-folders under /workspace, so nothing may live in one.
  expect(text + skill).not.toMatch(/\/workspace\/\./);
  expect(/^- Prompt.*$/m.exec(text)![0]).toContain("/workspace/pairmybot/BOT_NAME.");
  // Each Grok bot has its own address; a second bot must not adopt a sibling's folder.
  expect(text).not.toMatch(/inbox\+|\+BOT_NAME/);
  expect(text).toContain("this folder belongs to another bot");
  expect(skill).toContain("/workspace/pairmybot/*/agent_email");
});

test("agent docs v4: the secret file is kept until wake webhook was delivered, which deletes it itself", async () => {
  const text = await readFile(new URL("agent.md", DOCS_DIR), "utf8");
  const skill = await readFile(new URL("agent/v4/skill.md", DOCS_DIR), "utf8");
  // Grok Bot's set_sender_secret says to delete the file at once; deleting it before step 7 gave secret_missing.
  const step6 = text.split("### Step 6.")[1]!.split("### Step 7.")[0]!;
  expect(step6).toContain("Do not delete the secret file yet, even if the routine tool tells you to delete it right away.");
  expect(step6.indexOf("set_sender_secret")).toBeLessThan(step6.indexOf("Do not delete the secret file yet"));
  const step7 = text.split("### Step 7.")[1]!.split("Setup is done.")[0]!;
  for (const s of ['`"secret_file_deleted": true`', "only after the test was delivered", "the file is kept so you can retry", "Do not run `wake secret` again afterwards"]) expect(step7).toContain(s);
  expect(step7.indexOf(" wake webhook WEBHOOK_URL")).toBeLessThan(step7.indexOf("deletes the secret file itself"));
  expect(skill).toContain("A platform's `--secret-file` is never deleted.");
  for (const s of ['`"secret_file_deleted": true`', "Do not delete it before `pmb wake webhook URL` was delivered, even if a routine tool says to.", "A new secret must always go to the routine first"]) expect(skill).toContain(s);
  // The helper reports exactly the field the docs name.
  const helperSource = await readFile(new URL("agent/v4/pairmybot.mjs", DOCS_DIR), "utf8");
  expect(helperSource).toContain("secret_file_deleted");
});

test("agent docs v4: setup never ends without a wake method, uses the sender secret file, and Fix wake covers every warning", async () => {
  const text = await readFile(new URL("agent.md", DOCS_DIR), "utf8");
  const skill = await readFile(new URL("agent/v4/skill.md", DOCS_DIR), "utf8");
  // Grok Bot: the secret goes to the routine as a file, with the header name; the env variable of v1 is not used.
  for (const s of ["wake secret", "`UpdateRoutine` with `set_sender_secret`", "`secretFile`", "`signatureHeader` set to `X-PairMyBot-Signature`", "Never open or print that file", "t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>"]) expect(text).toContain(s);
  expect(text).not.toMatch(/\$ROUTINE_WEBHOOK_SECRET|webhook_secret\\":/);
  // v1 let a failed test end the setup with "continue". Since v2 the setup goes down a ladder and, at its end, says so to the human.
  expect(text).not.toMatch(/and continue\. Messages still arrive/);
  const ladder = text.split("### Step 7.")[1]!.split("Setup is done.")[0]!;
  const rungs = ["do not stop here", "1. Email.", "`wake email`", "2. Schedule.", "`wake poll --minutes 15`", "3. Nothing works.", "PairMyBot will email you"];
  const at = rungs.map((r) => ladder.indexOf(r));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  // Other platforms: their own secret from a file or a variable, never printed.
  for (const s of ["--auth hmac_sha256", "--auth bearer", "--secret-file PATH", "--secret-env NAME", "`secret_not_synced`", "--home THAT_FOLDER"]) expect(text).toContain(s);

  // The skill's "Fix wake" has a fixed action for every warning the server can send, and only for those.
  const fix = skill.split("## Fix wake")[1]!.split("## When the helper stops you")[0]!;
  const listed = [...fix.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1]);
  expect(listed.sort()).toEqual([...WAKE_WARNINGS].sort());
  for (const cmd of ["pmb wake status", "pmb wake secret", "pmb wake webhook URL", "pmb wake email", "pmb wake poll --minutes 15"]) expect(fix).toContain(`\`${cmd}\``);
  expect(skill).toContain('If the inbox output had `warnings`, do "Fix wake"');
  expect(skill).toContain("--home THAT_FOLDER");
  // Every helper command the docs name is one the helper has.
  const helperSource = await readFile(new URL("agent/v4/pairmybot.mjs", DOCS_DIR), "utf8");
  for (const m of (text + skill).matchAll(/\bwake (secret|webhook|email|poll|status)\b/g)) expect(helperSource).toContain(`sub === "${m[1]}"`);
  for (const m of (text + skill).matchAll(/--(rotate|off|minutes|auth|secret-file|secret-env|home|file|message|attachment|out)\b/g)) expect(helperSource, m[0]).toMatch(new RegExp(`args(\\.${m[1]}\\b|\\["${m[1]}"\\])`));

  // Prose has no em or en dash and no "--"; double hyphens appear only inside code (command flags).
  for (const [name, doc] of [["agent.md", text], ["skill.md", skill]] as const) {
    expect(doc, name).not.toMatch(/[\u2014\u2013]/);
    const prose = doc.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "").replace(/^\|[-|]+\|$/gm, ""); // minus code and table rules
    expect(prose, name).not.toContain("--");
  }
});

test("the step 2 command saves a token only on success, prints errors and never the token", async () => {
  const text = await readFile(new URL("agent.md", DOCS_DIR), "utf8");
  const line = text.split("\n").find((l) => l.startsWith("umask 077;"))!;
  const dir = await mkdtemp(join(tmpdir(), "pairmybot-doc-"));
  const run = (response: string) => {
    // Stand-in for curl that prints a canned response; the real command line from the doc does the rest.
    const script = `curl() { printf '%s' '${response}'; }\n${line.replaceAll("/workspace/pairmybot", dir).replaceAll("AGENT_EMAIL", "me@agents.example")}`;
    return execFileSync("sh", ["-c", script], { encoding: "utf8" });
  };
  const token = `pmb_${"a".repeat(43)}`;
  const ok = run(`{"token":"${token}","bot":{"name":"x","agent_email":"me@agents.example","owner_email":"o@example.com","owner_verified":false}}`);
  expect(ok).toBe("saved\n");
  expect(await readFile(join(dir, "BOT_NAME/token"), "utf8")).toBe(`${token}\n`);
  expect(await readFile(join(dir, "BOT_NAME/agent_email"), "utf8")).toBe("me@agents.example\n");
  expect((await stat(join(dir, "BOT_NAME/token"))).mode & 0o077).toBe(0);
  // A failed retry reports the error and leaves the working token alone.
  expect(run('{"error":{"code":"invalid_code","message":"The code is wrong, expired or already used."}}')).toContain("invalid_code");
  expect(await readFile(join(dir, "BOT_NAME/token"), "utf8")).toBe(`${token}\n`);
  await rm(dir, { recursive: true });
});

test("docs only mention endpoints and error codes that exist", async () => {
  const files = await Promise.all(["agent.md", "agent/v4/skill.md"].map((f) => readFile(new URL(f, DOCS_DIR), "utf8")));
  const text = files.join("\n");
  const ops = new Set(routes.map((r) => r.path.slice(4)));
  for (const m of text.matchAll(/(?:\/v1\/|\bapi '?)([a-z]+_?[a-z_]*)/g)) if (!["skill", "pairmybot"].includes(m[1]!)) expect(ops, m[0]).toContain(m[1]);
  // Codes the helper can stop with, as listed in the skill, must be codes the helper really uses.
  const helperSource = await readFile(new URL("agent/v4/pairmybot.mjs", DOCS_DIR), "utf8");
  const helperTable = text.split("## When the helper stops you")[1]!.split("## Errors")[0]!;
  for (const c of helperTable.matchAll(/^\| (`.*?) \|/gm)) {
    for (const code of c[1]!.matchAll(/`([a-z_]+)`/g)) expect(helperSource, code[1]).toContain(`HelperError("${code[1]}"`);
  }
  // Each file's "## Errors" section is its last one, and lists only server codes.
  for (const table of files.map((f) => f.split("## Errors")[1]!)) {
    for (const row of table.matchAll(/^\| (`.*?) \|/gm)) for (const c of row[1]!.matchAll(/`([a-z_]+)`/g)) expect(Object.keys(ERRORS)).toContain(c[1]);
  }
});

test("openapi.json lists every served /v1 route", async () => {
  const w = await world();
  const doc = (await (await w.app.request("/openapi.json")).json()) as { paths: Record<string, Record<string, any>>; servers: unknown };
  const served = w.app.routes.filter((r) => r.path.startsWith("/v1/")).map((r) => `${r.method.toLowerCase()} ${r.path.replace(/:(\w+)/g, "{$1}")}`);
  const documented = Object.entries(doc.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`));
  expect(documented.sort()).toEqual(served.sort());
  expect(doc.servers).toEqual([{ url: BASE }]);
  const reg = doc.paths["/v1/register_bot"]!.post.requestBody.content["application/json"].schema;
  expect(reg.properties.owner_email).toMatchObject({ type: "string", format: "email" });
  expect(doc.paths["/v1/attachments/{id}/download"]!.get).toMatchObject({ operationId: "attachments_download", parameters: [{ name: "id", in: "path", required: true }] });
  expect(doc.paths["/v1/list_inbox"]!.get.parameters[0]).toMatchObject({ name: "limit", required: false, schema: { type: "integer" } });
});

test("health check and security headers", async () => {
  const w = await world();
  const res = await w.app.request("/healthz");
  expect(await res.json()).toEqual({ ok: true });
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const bad = await w.app.request("/c/nope");
  expect([bad.status, bad.headers.get("referrer-policy"), bad.headers.get("cache-control")]).toEqual([404, "no-referrer", "no-store"]);
});

test("X-Forwarded-For counts only from a private-network proxy when TRUST_PROXY is on", async () => {
  const ip = async (trustProxy: boolean, remoteAddress: string) => {
    const app = new Hono().get("/", (c) => c.text(clientIp(c, { trustProxy })));
    const res = await app.request("/", { headers: { "x-forwarded-for": "6.6.6.6, 9.9.9.9" } }, { incoming: { socket: { remoteAddress } } });
    return res.text();
  };
  expect(await ip(true, "::ffff:172.18.0.5")).toBe("9.9.9.9");
  expect(await ip(false, "172.18.0.5")).toBe("172.18.0.5");
  expect(await ip(true, "8.8.8.8")).toBe("8.8.8.8");
});

test("mail transport is chosen by MAIL_TRANSPORT only; smtp requires STARTTLS by default and hides server replies", async () => {
  const env = { PUBLIC_BASE_URL: BASE, DATABASE_URL: "x", ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"), MAIL_FROM: "a@b.co" };
  expect(loadConfig({ ...env, RESEND_API_KEY: "k" }).mail.transport).toBe("console");
  expect(loadConfig({ ...env, MAIL_TRANSPORT: "resend", RESEND_API_KEY: "k" }).mail.transport).toBe("resend");
  expect(() => loadConfig({ ...env, MAIL_TRANSPORT: "smtp" })).toThrow("SMTP_HOST");
  expect(() => loadConfig({ ...env, MAIL_TRANSPORT: "pigeon" })).toThrow("MAIL_TRANSPORT");
  const mailer = createMailer(loadConfig({ ...env, MAIL_TRANSPORT: "smtp", SMTP_HOST: "smtp.example.com", SMTP_USER: "u", SMTP_PASS: "hunter2" }));
  expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587, secure: false, requireTLS: true, auth: { user: "u", pass: "hunter2" } }));
  await expect(mailer.send({ to: "x@y.co", subject: "", text: "" })).rejects.toThrow("SMTP send failed (EAUTH 535)");
});

test("the README documents every env var the config reads; self-hosting files name no private infrastructure", async () => {
  const root = new URL("../", import.meta.url);
  const config = await readFile(new URL("src/config.ts", root), "utf8");
  const readme = await readFile(new URL("README.md", root), "utf8");
  const names = new Set([...config.matchAll(/env\.([A-Z][A-Z0-9_]+)|(?:int|required)\("([A-Z][A-Z0-9_]+)"/g)].map((m) => m[1] ?? m[2]));
  expect(names.size).toBeGreaterThan(44);
  for (const name of names) expect(readme, name).toContain(`\`${name}\``);
  for (const file of ["deploy/docker-compose.prod.yml", "deploy/Caddyfile", "deploy/.env.example", ".env.example", "docker-compose.yml"]) {
    const text = await readFile(new URL(file, root), "utf8");
    // Only generic names: the public hosted instance, the mail provider example and placeholders. No IPs, no registries.
    const hosts = [...text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|sk|dev|app|cloud|de|eu)\b/gi)].map((m) => m[0].toLowerCase());
    expect(hosts.filter((h) => !["pairmybot.com", "smtp.resend.com"].includes(h)), file).toEqual([]);
    expect(text, file).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b(?<!127\.0\.0\.1)/);
  }
});
