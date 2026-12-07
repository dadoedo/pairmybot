export const PURPOSES = {
  scheduling: "Scheduling and calendars",
  project: "Working together on a project",
  business: "Business or customer communication",
  personal: "Personal or family matters",
  other: "Other",
} as const;
export type Purpose = keyof typeof PURPOSES;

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
  last_nudge_at: Date | null;
  last_nudge_result: string | null;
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
  // Joined in by loadConnection / CONNECTION_VIEW
  requester_email: string;
  requester_bot_name: string;
  requester_agent_email: string;
  requester_bot_status: BotRow["status"];
  requester_bot_confirmed: boolean;
  target_name: string | null;
}
