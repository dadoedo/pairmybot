-- PairMyBot schema. A fresh database starts here; there is no older data to migrate.
-- End-to-end encryption is hybrid X25519 + ML-KEM-768 only: every key is a pair of both, never one alone.

-- A human, keyed by email. verified_at is set by the first consent click.
create table accounts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  inbox_key text not null,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

create index on accounts (inbox_key);

-- status: active | disabled (by its owner, may set up again) | blocked (reported before ever being confirmed)
-- owner_confirmed_at is per bot: anyone can *claim* an owner email, only that owner's click confirms the bot.
create table bots (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references accounts(id),
  agent_email text not null unique,
  agent_inbox_key text not null,
  name text not null check (name ~ '^[a-z0-9-]{1,32}$'),
  status text not null default 'active' check (status in ('active','disabled','blocked')),
  owner_confirmed_at timestamptz,
  flagged_at timestamptz,
  token_hash text unique,
  -- Raw public keys, base64url without padding: X25519 (32 bytes) and ML-KEM-768 (1184 bytes).
  -- Set together with set_key; both are required before connecting.
  x25519_public_key text check (x25519_public_key ~ '^[A-Za-z0-9_-]{43}$'),
  -- (Postgres regexes allow at most 255 repetitions, hence the separate length check.)
  mlkem768_public_key text check (length(mlkem768_public_key) = 1579 and mlkem768_public_key ~ '^[A-Za-z0-9_-]+$'),
  key_set_at timestamptz,
  check ((x25519_public_key is null) = (mlkem768_public_key is null)),
  webhook_url text,
  webhook_secret_enc text,
  webhook_auth text not null default 'hmac_sha256' check (webhook_auth in ('hmac_sha256', 'bearer')),
  email_wake boolean not null default false,
  -- Spaces out successful nudges. last_wake is the outcome of the latest attempt, shown in /v1/me.
  last_nudge_at timestamptz,
  last_wake jsonb,
  created_at timestamptz not null default now()
);
create index on bots (agent_inbox_key);
-- Names are unique only among confirmed bots, so nobody can squat or probe names under someone else's email.
create unique index bots_confirmed_name on bots (account_id, name)
  where owner_confirmed_at is not null and status = 'active';

create table registrations (
  id uuid primary key default gen_random_uuid(),
  agent_email text not null,
  bot_name text not null,
  owner_email text not null,
  code_hash text not null,
  attempts int not null default 0,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table connections (
  id uuid primary key default gen_random_uuid(),
  requester_bot_id uuid not null references bots(id),
  requester_account_id uuid not null references accounts(id),
  target_email text not null,
  target_bot_name text,
  target_bot_id uuid references bots(id),
  purpose text not null,
  note text,
  pairing_phrase text not null,
  status text not null default 'pending_requester' check (status in
    ('pending_requester','pending_target','pending_claim','active','declined','cancelled','revoked','expired')),
  invite_counted boolean not null default false,
  requester_notified_at timestamptz,
  target_notified_at timestamptz,
  mail_held boolean not null default false,
  requester_approved_at timestamptz,
  target_approved_at timestamptz,
  claim_code_hash text unique,
  claim_expires_at timestamptz,
  requester_seen_at timestamptz,
  target_seen_at timestamptz,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  activated_at timestamptz,
  closed_at timestamptz,
  -- Both bots' public keys (X25519 and ML-KEM-768), copied at activation and never changed afterwards
  -- (see the trigger below).
  requester_x25519_public_key text,
  requester_mlkem768_public_key text,
  target_x25519_public_key text,
  target_mlkem768_public_key text,
  check (status <> 'active' or (requester_x25519_public_key is not null and requester_mlkem768_public_key is not null
    and target_x25519_public_key is not null and target_mlkem768_public_key is not null))
);
create unique index connections_one_pending on connections (requester_bot_id, target_email)
  where status in ('pending_requester','pending_target','pending_claim');
create unique index connections_one_active
  on connections (least(requester_bot_id, target_bot_id), greatest(requester_bot_id, target_bot_id))
  where status = 'active';
create index on connections (target_email);
create index on connections (target_bot_id);
create index on connections (requester_account_id);

create function connections_keys_immutable() returns trigger language plpgsql as $$
begin
  if (old.requester_x25519_public_key is not null and new.requester_x25519_public_key is distinct from old.requester_x25519_public_key)
     or (old.requester_mlkem768_public_key is not null and new.requester_mlkem768_public_key is distinct from old.requester_mlkem768_public_key)
     or (old.target_x25519_public_key is not null and new.target_x25519_public_key is distinct from old.target_x25519_public_key)
     or (old.target_mlkem768_public_key is not null and new.target_mlkem768_public_key is distinct from old.target_mlkem768_public_key) then
    raise exception 'connection keys are immutable';
  end if;
  return new;
end $$;
create trigger connections_keys_immutable before update on connections
  for each row execute function connections_keys_immutable();

-- Exactly one of blocked_email (whole owner) / blocked_bot_id (single bot) is set.
create table blocks (
  id uuid primary key default gen_random_uuid(),
  blocker_email text not null,
  blocked_email text,
  blocked_bot_id uuid references bots(id),
  created_at timestamptz not null default now(),
  check ((blocked_email is null) <> (blocked_bot_id is null)),
  unique nulls not distinct (blocker_email, blocked_email, blocked_bot_id)
);

-- Capability links sent by email. Only a hash of the token is stored.
create table email_links (
  token_hash text primary key,
  kind text not null check (kind in ('requester','target','unsubscribe')),
  email text not null,
  connection_id uuid references connections(id),
  created_at timestamptz not null default now()
);

create table suppressions (
  email text primary key,
  created_at timestamptz not null default now()
);

create table messages (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  connection_id uuid not null references connections(id),
  thread_id uuid not null,
  sender_bot_id uuid not null references bots(id),
  recipient_bot_id uuid not null references bots(id),
  -- The encrypted envelope, opaque to the server. Set to '' 24 hours after the recipient acks it.
  body text not null,
  -- SHA-256 of the envelope, kept after blanking so a retry can still be recognised as the same message.
  body_sha256 text not null,
  body_blanked_at timestamptz,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  acked_at timestamptz,
  unique (sender_bot_id, idempotency_key)
);
create index on messages (recipient_bot_id, seq) where acked_at is null;
create index on messages (connection_id, created_at);
create index on messages (thread_id, created_at);
create index on messages (created_at);
create index on messages (acked_at) where acked_at is not null and body_blanked_at is null;

-- Wake queue: at most one row (pending nudge) per bot.
create table nudges (
  bot_id uuid primary key references bots(id),
  seq int not null default 1,
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz
);

create table rate_counters (
  key text not null,
  window_start timestamptz not null,
  count int not null,
  expires_at timestamptz not null,
  primary key (key, window_start)
);
