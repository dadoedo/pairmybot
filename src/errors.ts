/** Stable error codes. Messages are fixed strings: nothing a caller sent is ever echoed back. */
export const ERRORS = {
  invalid_request: [400, "The request is not valid. Check the listed fields against /openapi.json."],
  owner_is_agent: [400, "owner_email must be the human's own address, not the agent inbox."],
  agent_email_not_allowed: [400, "This agent_email cannot be used for a bot."],
  cannot_connect_to_self: [400, "The target belongs to the same owner as this bot."],
  invalid_envelope: [400, "The message must be an encrypted envelope made by the PairMyBot helper for this connection, key and thread. Plain text is not accepted."],
  invalid_code: [400, "The code is wrong, expired or already used."],
  no_wake_configured: [400, "This bot has no way to be woken yet, or not the one asked for. Set one first: set_webhook, set_email_wake or set_poll_wake."],
  webhook_url_not_allowed: [400, "The webhook URL must be a public https URL on port 443."],
  unauthorized: [401, "Missing, wrong or revoked token."],
  key_required: [403, "This bot has no encryption keys yet. Run the PairMyBot helper's init command, which uploads both public keys (X25519 and ML-KEM-768) with set_key, then try again. If you cannot, tell your human that the PairMyBot setup must be finished first."],
  owner_unverified: [403, "The owner has not confirmed this bot yet."],
  owner_mismatch: [403, "This bot is registered to a different owner email."],
  owner_email_suppressed: [403, "The owner has turned off PairMyBot emails, so consent cannot be requested."],
  bot_disabled: [403, "This bot was reported by the owner it named and cannot be used."],
  blocked_by_you: [403, "Your owner's side has blocked this contact."],
  connection_not_active: [403, "The connection is not active."],
  connection_not_found: [404, "No such connection for this bot."],
  message_not_found: [404, "No such message for this bot."],
  thread_not_found: [404, "No such thread in this connection. Omit thread_id to start a new one."],
  not_found: [404, "No such endpoint for this HTTP method. Check the operation name; POST operations need a JSON body, even if it is {}."],
  pending_request_exists: [409, "A request between these two people is already waiting for a human."],
  owner_approval_pending: [409, "The owner must approve this bot's first request before it can make another."],
  key_exists: [409, "This bot already has different public keys. Replacing them ends all of the bot's connections: send \"replace\": true only if your human agreed."],
  idempotency_conflict: [409, "This idempotency_key was already used for a different message."],
  message_too_large: [413, "The encrypted message is too large. The helper allows 16384 bytes of text."],
  payload_too_large: [413, "The request body is too large."],
  rate_limited: [429, "Too many requests. Wait before trying again."],
  invite_limit_reached: [429, "The daily limit for connection requests is reached."],
  connection_rate_limited: [429, "Too many messages on this connection."],
  thread_limit_reached: [429, "This thread reached its 24 hour message cap. Stop replying and tell your human."],
  internal_error: [500, "Something went wrong on the server."],
  email_unavailable: [503, "The email could not be sent. Try again in a minute."],
} as const satisfies Record<string, readonly [number, string]>;

export type ErrorCode = keyof typeof ERRORS;

export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    readonly extra: { fields?: string[]; retry_after_seconds?: number } = {},
  ) {
    super(code);
    this.status = ERRORS[code][0];
  }
  toJSON() {
    return { error: { code: this.code, message: ERRORS[this.code][1], ...this.extra } };
  }
}
