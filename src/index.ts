import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { Ctx } from "./context.js";
import { connect, migrate } from "./db.js";
import { createMailer } from "./mailer.js";
import { HttpWebhookSender } from "./webhook.js";
import { startWorker } from "./worker.js";

const cfg = loadConfig();
const sql = connect(cfg.databaseUrl);
await migrate(sql);

const ctx = new Ctx(cfg, sql, createMailer(cfg), new HttpWebhookSender(cfg.allowInsecureWebhooks));
const app = await createApp(ctx);
const stopWorker = startWorker(ctx);
const server = serve({ fetch: app.fetch, port: cfg.port }, () => console.log(`BotConnect listening on port ${cfg.port} (mail: ${cfg.mail.transport})`));

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 15_000).unref();
    server.close(async () => {
      await stopWorker();
      await ctx.flush();
      await sql.end();
      process.exit(0);
    });
  });
}
