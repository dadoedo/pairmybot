import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { mountApi } from "./api.js";
import { logError, type Ctx } from "./context.js";
import { mountDocs } from "./docs.js";
import { ApiError } from "./errors.js";
import type { AppEnv } from "./http.js";
import { mountPages } from "./pages.js";
import { renderNotFound } from "./layout.js";
import { isTokenPath, REDIRECTS } from "./site.js";

/** API, token and agent-file paths, and anything that looks like a file other than a web page. */
const MACHINE_PATH = /^\/(v1|c|u|agent)(\/|$)|\.(?!html$)[a-z0-9]+$/i;

export async function createApp(ctx: Ctx): Promise<Hono<AppEnv>> {
  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const url = new URL(c.req.url);
    const canonical = new URL(ctx.cfg.publicBaseUrl);
    const host = (c.req.header("host") ?? url.host).split(":")[0];
    const www = host === `www.${canonical.hostname}`;
    let path = url.pathname;
    const skipSlash = path.startsWith("/assets") || path.startsWith("/v1/") || path.startsWith("/c/") || path.startsWith("/u/") || path.startsWith("/healthz");
    if (!skipSlash && path.length > 1 && path.endsWith("/")) path = path.replace(/\/+$/, "") || "/";
    path = REDIRECTS[path] ?? path;
    const redirect = www || path !== url.pathname;
    if (!redirect) await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("content-security-policy", "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (ctx.cfg.publicBaseUrl.startsWith("https:")) c.header("strict-transport-security", "max-age=31536000");
    if (isTokenPath(c.req.path)) {
      c.header("cache-control", "no-store");
      c.header("x-robots-tag", "noindex, nofollow");
    }
    // 308 for www, so that an API POST stays a POST.
    if (redirect) {
      // A redirect target may name a section. The query goes before that fragment.
      const [target, anchor] = path.split("#");
      return c.redirect(`${canonical.origin}${target}${url.search}${anchor ? `#${anchor}` : ""}`, www ? 308 : 301);
    }
  });
  // 16 kB of text can grow about sixfold when JSON-escaped.
  app.use(bodyLimit({ maxSize: 128 * 1024, onError: () => { throw new ApiError("payload_too_large"); } }));

  app.get("/healthz", async (c) => {
    await ctx.sql`select 1`;
    return c.json({ ok: true });
  });
  mountApi(app, ctx);
  mountPages(app, ctx);
  await mountDocs(app, ctx.cfg);

  // A browser asking for a missing page gets the HTML 404. Everything else keeps the JSON answer agents expect.
  app.notFound((c) => {
    if (MACHINE_PATH.test(c.req.path) || !c.req.header("accept")?.includes("text/html")) return c.json(new ApiError("not_found").toJSON(), 404);
    return c.body(renderNotFound(ctx.cfg), 404, { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", vary: "accept" });
  });
  app.onError((err, c) => {
    let e = err;
    if (!(e instanceof ApiError)) {
      logError("request", err);
      e = new ApiError("internal_error");
    }
    const api = e as ApiError;
    if (api.extra.retry_after_seconds) c.header("retry-after", String(api.extra.retry_after_seconds));
    return c.json(api.toJSON(), api.status as 400);
  });
  return app;
}
