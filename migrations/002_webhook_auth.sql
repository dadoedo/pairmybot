alter table bots
  add column webhook_auth text not null default 'hmac_sha256' check (webhook_auth in ('hmac_sha256', 'bearer')),
  add column last_wake jsonb;
-- last_wake replaces this; last_nudge_at stays, it spaces out successful nudges.
alter table bots drop column last_nudge_result;
