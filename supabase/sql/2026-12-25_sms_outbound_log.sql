-- Applied Dec 25, 2026 (migration sms_outbound_log).
-- Record of every text Donna sends, so a reply on the shared number can be routed to the business that texted that person most recently.
create table if not exists public.sms_outbound_log (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references public.accounts(id) on delete cascade,
  to_l10 text not null,
  via text not null default 'notifications',
  sid text,
  created_at timestamptz not null default now()
);
create index if not exists sms_outbound_log_to_idx on public.sms_outbound_log (to_l10, created_at desc);
alter table public.sms_outbound_log enable row level security;
