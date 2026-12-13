-- Wake reliability. Every statement can run again without changing anything, and none removes data.

-- A third signature scheme, timestamped_hmac_sha256 (Stripe style), next to the two existing ones.
alter table bots drop constraint if exists bots_webhook_auth_check;
alter table bots add constraint bots_webhook_auth_check
  check (webhook_auth in ('hmac_sha256', 'bearer', 'timestamped_hmac_sha256'));

alter table bots
  -- When the bot last read its inbox: the only proof that a wake really reached it.
  add column if not exists last_inbox_at timestamptz,
  -- Set when something arrives for the bot, cleared when it reads its inbox. While it is set, the
  -- bot has been (or should have been) woken and has not looked yet.
  add column if not exists wake_pending_since timestamptz,
  -- When a wake first got through for the current wake_pending_since. Only from then on is a bot that
  -- has not read its inbox late; mail that waited before any wake was set up does not count against it.
  add column if not exists wake_nudged_at timestamptz,
  -- Reminder nudges already sent for the current wake_pending_since (at most 4).
  add column if not exists reminders_sent int not null default 0,
  -- Webhook attempts that failed in a row. From 2 on, nudges fall back to email_wake if it is on.
  add column if not exists webhook_failures int not null default 0,
  -- Spaces out nudge emails, also when they are sent as a fallback for a failing webhook.
  add column if not exists last_email_nudge_at timestamptz,
  -- The bot declared that a scheduled job reads its inbox this often. Null: it does not.
  add column if not exists poll_interval_minutes int check (poll_interval_minutes between 5 and 1440),
  -- Last "we could not wake your assistant" email to the owner: at most one a day.
  add column if not exists owner_alerted_at timestamptz;

create index if not exists bots_wake_pending on bots (wake_pending_since) where wake_pending_since is not null;

-- Bots that already have something waiting from before this migration get the same care as new arrivals.
update bots b set wake_pending_since = now()
where b.wake_pending_since is null and b.status = 'active' and (
  exists (select 1 from messages m join connections c on c.id = m.connection_id
          where m.recipient_bot_id = b.id and m.acked_at is null and c.status = 'active')
  or exists (select 1 from connections c where c.status = 'active'
             and ((c.requester_bot_id = b.id and c.requester_seen_at is null) or (c.target_bot_id = b.id and c.target_seen_at is null))));
