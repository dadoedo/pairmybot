-- File attachments. The files themselves are never here: they are encrypted by the sender's helper and
-- go straight to object storage (R2) under the key attachments/<id>. A row only tracks size, owner and
-- lifetime. File names, types, keys and hashes travel inside the encrypted message; the server never sees them.

-- pending: the sender got an upload link. attached: bound to a message, the recipient may download it.
-- deleted: the object is gone from storage; the row stays for two days, because the daily limits count it.
create table if not exists attachments (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references connections(id),
  sender_bot_id uuid not null references bots(id),
  -- Null while pending, and again once the message row itself was deleted.
  message_id uuid references messages(id) on delete set null,
  ciphertext_bytes int not null check (ciphertext_bytes > 0),
  status text not null default 'pending' check (status in ('pending', 'attached', 'deleted')),
  created_at timestamptz not null default now(),
  attached_at timestamptz,
  expires_at timestamptz not null,
  deleted_at timestamptz
);
create index if not exists attachments_connection_created on attachments (connection_id, created_at);
create index if not exists attachments_sender_created on attachments (sender_bot_id, created_at);
create index if not exists attachments_message on attachments (message_id) where message_id is not null;
create index if not exists attachments_live_expiry on attachments (expires_at) where status <> 'deleted';
create index if not exists attachments_deleted_created on attachments (created_at) where status = 'deleted';
