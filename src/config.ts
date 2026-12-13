import { randomBytes } from "node:crypto";

export interface Limits {
  registerPerAgentPerHour: number;
  registerPerIpPerHour: number;
  verifyPerIpPerHour: number;
  pagePostsPerIpPerHour: number;
  apiPerBotPerMinute: number;
  invitesPerOwnerPerDay: number;
  unconfirmedMailsPerOwnerPerDay: number;
  invitesPerRecipientPerDay: number;
  claimsPerBotPerHour: number;
  wakeTestsPerBotPerHour: number;
  messagesPerConnectionPerHour: number;
  messagesPerConnectionPerDay: number;
  messagesPerThreadPerDay: number;
  /** Encrypted envelope, in bytes. 16 KiB of text becomes about 23.3 KiB of envelope (with the 1088-byte ML-KEM ciphertext). */
  maxEnvelopeBytes: number;
}

export type MailConfig =
  | { transport: "console" }
  | { transport: "resend"; apiKey: string }
  | { transport: "smtp"; host: string; port: number; secure: boolean; user?: string; pass?: string };

export interface Config {
  publicBaseUrl: string;
  databaseUrl: string;
  port: number;
  encryptionKey: Buffer;
  mail: MailConfig;
  mailFrom: string;
  /** Bare address from mailFrom; bots use it as the sender filter for the email wake routine. */
  mailFromAddress: string;
  trustProxy: boolean;
  allowInsecureWebhooks: boolean;
  agentEmailDomains: string[];
  messageRetentionDays: number;
  connectionRequestTtlDays: number;
  /** Emails can be greylisted for 15 minutes or more, so codes outlive that comfortably. */
  registrationCodeTtlSeconds: number;
  claimCodeTtlSeconds: number;
  webhookNudgeIntervalSeconds: number;
  emailNudgeIntervalSeconds: number;
  nudgeMaxAttempts: number;
  /** Webhook attempts that must fail in a row before a nudge goes out by email instead (if email_wake is on). */
  webhookFailuresBeforeEmail: number;
  limits: Limits;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const production = env.NODE_ENV === "production";
  const required = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`Missing required env var ${name}`);
    return v;
  };
  const int = (name: string, fallback: number): number => {
    const raw = env[name];
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
    return n;
  };

  const base = new URL(required("PUBLIC_BASE_URL"));
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("PUBLIC_BASE_URL must be http(s)");
  if (base.pathname !== "/" || base.search || base.hash) throw new Error("PUBLIC_BASE_URL must be an origin without a path");

  let encryptionKey: Buffer;
  if (env.ENCRYPTION_KEY) {
    encryptionKey = Buffer.from(env.ENCRYPTION_KEY, "base64");
    if (encryptionKey.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes, base64 encoded");
  } else if (production) {
    throw new Error("Missing required env var ENCRYPTION_KEY");
  } else {
    console.warn("ENCRYPTION_KEY not set: using a random key, stored webhook secrets will not survive a restart");
    encryptionKey = randomBytes(32);
  }

  const mailFrom = env.MAIL_FROM || `PairMyBot <bot@${base.hostname}>`;
  const transport = env.MAIL_TRANSPORT || "console";
  let mail: MailConfig;
  if (transport === "console") {
    mail = { transport };
  } else if (transport === "resend") {
    required("MAIL_FROM");
    mail = { transport, apiKey: required("RESEND_API_KEY") };
  } else if (transport === "smtp") {
    required("MAIL_FROM");
    if (env.SMTP_USER && !env.SMTP_PASS) throw new Error("SMTP_USER is set but SMTP_PASS is not");
    mail = {
      transport,
      host: required("SMTP_HOST"),
      port: int("SMTP_PORT", 587),
      secure: env.SMTP_SECURE === "true",
      user: env.SMTP_USER || undefined,
      pass: env.SMTP_PASS || undefined,
    };
  } else {
    throw new Error("MAIL_TRANSPORT must be console, smtp or resend");
  }

  return {
    publicBaseUrl: base.origin,
    databaseUrl: required("DATABASE_URL"),
    port: int("PORT", 3000),
    encryptionKey,
    mail,
    mailFrom,
    mailFromAddress: /<([^>]+)>/.exec(mailFrom)?.[1] ?? mailFrom,
    trustProxy: env.TRUST_PROXY === "true",
    allowInsecureWebhooks: !production && env.ALLOW_INSECURE_WEBHOOKS === "true",
    agentEmailDomains: (env.AGENT_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean),
    messageRetentionDays: int("MESSAGE_RETENTION_DAYS", 30),
    connectionRequestTtlDays: int("CONNECTION_REQUEST_TTL_DAYS", 7),
    registrationCodeTtlSeconds: 60 * int("REGISTRATION_CODE_TTL_MINUTES", 60),
    claimCodeTtlSeconds: 60 * int("CLAIM_CODE_TTL_MINUTES", 60),
    webhookNudgeIntervalSeconds: int("WEBHOOK_NUDGE_INTERVAL_SECONDS", 30),
    emailNudgeIntervalSeconds: int("EMAIL_NUDGE_INTERVAL_SECONDS", 300),
    nudgeMaxAttempts: int("NUDGE_MAX_ATTEMPTS", 8),
    webhookFailuresBeforeEmail: int("WEBHOOK_FAILURES_BEFORE_EMAIL", 2),
    limits: {
      registerPerAgentPerHour: int("LIMIT_REGISTER_PER_AGENT_HOUR", 5),
      registerPerIpPerHour: int("LIMIT_REGISTER_PER_IP_HOUR", 20),
      verifyPerIpPerHour: int("LIMIT_VERIFY_PER_IP_HOUR", 60),
      pagePostsPerIpPerHour: int("LIMIT_PAGE_POSTS_PER_IP_HOUR", 120),
      apiPerBotPerMinute: int("LIMIT_API_PER_BOT_MINUTE", 120),
      invitesPerOwnerPerDay: int("LIMIT_INVITES_PER_OWNER_DAY", 10),
      unconfirmedMailsPerOwnerPerDay: int("LIMIT_UNCONFIRMED_MAILS_PER_OWNER_DAY", 3),
      invitesPerRecipientPerDay: int("LIMIT_INVITES_PER_RECIPIENT_DAY", 10),
      claimsPerBotPerHour: int("LIMIT_CLAIMS_PER_BOT_HOUR", 10),
      wakeTestsPerBotPerHour: int("LIMIT_WAKE_TESTS_PER_BOT_HOUR", 5),
      messagesPerConnectionPerHour: int("LIMIT_MESSAGES_PER_CONNECTION_HOUR", 60),
      messagesPerConnectionPerDay: int("LIMIT_MESSAGES_PER_CONNECTION_DAY", 200),
      messagesPerThreadPerDay: int("LIMIT_MESSAGES_PER_THREAD_DAY", 20),
      maxEnvelopeBytes: int("MAX_ENVELOPE_BYTES", 28672),
    },
  };
}
