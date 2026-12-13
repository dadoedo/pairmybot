export const PURPOSES = {
  scheduling: "Scheduling and calendars",
  project: "Working together on a project",
  business: "Business or customer communication",
  personal: "Personal or family matters",
  other: "Other",
} as const;
export type Purpose = keyof typeof PURPOSES;

/** Outcome of the latest wake attempt. http_status is null for email, or when the webhook gave no response. */
export interface WakeResult {
  channel: "webhook" | "email";
  ok: boolean;
  http_status: number | null;
  at: string;
}

export interface BotRow {
  id: string;
  account_id: string;
  owner_email: string;
  agent_email: string;
  name: string;
  status: "active" | "disabled" | "blocked";
  owner_confirmed_at: Date | null;
  webhook_url: string | null;
  email_wake: boolean;
  last_wake: WakeResult | null;
  last_inbox_at: Date | null;
  poll_interval_minutes: number | null;
  /** Raw public keys, base64url. Both null until the helper's init calls set_key, then both set. */
  x25519_public_key: string | null;
  mlkem768_public_key: string | null;
}

export type ConnectionStatus =
  | "pending_requester" | "pending_target" | "pending_claim"
  | "active" | "declined" | "cancelled" | "revoked" | "expired";

export const PENDING: ConnectionStatus[] = ["pending_requester", "pending_target", "pending_claim"];

export const LIVE: ConnectionStatus[] = [...PENDING, "active"];

export interface ConnectionRow {
  id: string;
  requester_bot_id: string;
  requester_account_id: string;
  target_email: string;
  target_bot_name: string | null;
  target_bot_id: string | null;
  purpose: Purpose;
  note: string | null;
  pairing_phrase: string;
  status: ConnectionStatus;
  invite_counted: boolean;
  created_at: Date;
  expires_at: Date;
  activated_at: Date | null;
  /** Copied from both bots at activation; immutable after that. */
  requester_x25519_public_key: string | null;
  requester_mlkem768_public_key: string | null;
  target_x25519_public_key: string | null;
  target_mlkem768_public_key: string | null;
  // Joined in by loadConnection / CONNECTION_VIEW
  requester_email: string;
  requester_bot_name: string;
  requester_agent_email: string;
  requester_bot_status: BotRow["status"];
  requester_bot_confirmed: boolean;
  target_name: string | null;
}
