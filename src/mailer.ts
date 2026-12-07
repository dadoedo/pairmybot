import { createTransport } from "nodemailer";
import type { Config, MailConfig } from "./config.js";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  headers?: Record<string, string>;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Prints the full email, codes and links included, so flows can be tested from the app log. */
export class ConsoleMailer implements Mailer {
  async send(mail: Mail): Promise<void> {
    console.log(`--- email (not sent) ---\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n------------------------`);
  }
}

export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(mail: Mail): Promise<void> {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject: mail.subject, text: mail.text, headers: mail.headers }),
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`Resend returned ${res.status}`);
  }
}

export class SmtpMailer implements Mailer {
  private readonly transport;

  constructor(
    cfg: Extract<MailConfig, { transport: "smtp" }>,
    private readonly from: string,
  ) {
    this.transport = createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: !cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async send(mail: Mail): Promise<void> {
    try {
      await this.transport.sendMail({ from: this.from, to: mail.to, subject: mail.subject, text: mail.text, headers: mail.headers });
    } catch (err) {
      // Keep only the codes: server replies can contain addresses or credentials.
      const e = err as { code?: string; responseCode?: number };
      throw new Error(`SMTP send failed (${e.code ?? "unknown"} ${e.responseCode ?? ""})`);
    }
  }
}

export function createMailer(cfg: Config): Mailer {
  switch (cfg.mail.transport) {
    case "smtp": return new SmtpMailer(cfg.mail, cfg.mailFrom);
    case "resend": return new ResendMailer(cfg.mail.apiKey, cfg.mailFrom);
    case "console": return new ConsoleMailer();
  }
}
