import type { Q } from "./db.js";
import { sha256 } from "./crypto.js";
import { ApiError, type ErrorCode } from "./errors.js";

export const HOUR = 3600;
export const DAY = 86400;

/** Fixed-window counter. Returns 0 when allowed, otherwise the seconds until the window resets. */
export async function tryHit(q: Q, key: string, limit: number, windowSeconds: number): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const start = now - (now % windowSeconds);
  const end = start + windowSeconds;
  const [row] = await q<{ count: number }[]>`
    insert into rate_counters (key, window_start, count, expires_at)
    values (${sha256(key)}, to_timestamp(${start}::float8), 1, to_timestamp(${end}::float8))
    on conflict (key, window_start) do update set count = rate_counters.count + 1
    returning count`;
  return row!.count <= limit ? 0 : Math.max(1, end - now);
}

/** Gives back one slot taken by tryHit in the current window, for work that then failed. */
export async function unhit(q: Q, key: string, windowSeconds: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await q`update rate_counters set count = count - 1
    where key = ${sha256(key)} and window_start = to_timestamp(${now - (now % windowSeconds)}::float8) and count > 0`;
}

export async function hit(q: Q, key: string, limit: number, windowSeconds: number, code: ErrorCode = "rate_limited"): Promise<void> {
  const retry = await tryHit(q, key, limit, windowSeconds);
  if (retry) throw new ApiError(code, { retry_after_seconds: retry });
}
