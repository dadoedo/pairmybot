import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";
import type { Config } from "./config.js";
import { isPublicAddress } from "./webhook.js";

export type AppEnv = { Bindings: Partial<HttpBindings> };

/**
 * X-Forwarded-For is used only with TRUST_PROXY=true and only when the socket peer is on a private
 * network (the reverse proxy). X-Forwarded-Proto is never needed: links are built from PUBLIC_BASE_URL.
 */
export function clientIp(c: Context, cfg: Pick<Config, "trustProxy">): string {
  const peer = (c.env as AppEnv["Bindings"] | undefined)?.incoming?.socket?.remoteAddress?.replace(/^::ffff:/, "");
  if (cfg.trustProxy && peer && !isPublicAddress(peer)) {
    // The last entry is the one our own proxy added; earlier ones are whatever the client sent.
    const last = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (last) return last;
  }
  return peer ?? "unknown";
}
