import type { Config } from "./config.js";
import type { Sql } from "./db.js";
import type { Mailer } from "./mailer.js";
import { R2 } from "./r2.js";
import type { WebhookSender } from "./webhook.js";

/** Shared dependencies, plus a tracker for work that runs after the response is sent. */
export class Ctx {
  private readonly running = new Set<Promise<void>>();

  constructor(
    readonly cfg: Config,
    readonly sql: Sql,
    readonly mailer: Mailer,
    readonly webhooks: WebhookSender,
    /** Object storage for attachments, or null when it is not configured. */
    readonly r2: R2 | null = cfg.r2 && new R2(cfg.r2),
  ) {}

  defer(work: () => Promise<void>): void {
    const p = work()
      .catch((err) => logError("background", err))
      .finally(() => this.running.delete(p));
    this.running.add(p);
  }

  async flush(): Promise<void> {
    while (this.running.size) await Promise.all(this.running);
  }
}

/** One structured info line. Callers pass ids and fixed words only, never addresses, URLs, codes or text. */
export function logEvent(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

/** Logs the error type and location only. Database errors can carry row data, so the full error is never logged. */
export function logError(where: string, err: unknown): void {
  const e = err as { name?: string; code?: string; message?: string; stack?: string };
  const isDb = e?.name === "PostgresError";
  const at = e?.stack?.split("\n").filter((l) => l.trim().startsWith("at ")).slice(0, 4).map((l) => l.trim()).join(" | ");
  console.error(JSON.stringify({ level: "error", where, name: e?.name, code: e?.code, message: isDb ? undefined : e?.message, at }));
}
