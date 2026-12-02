-- trading with PRKMN — Supabase Schema & RLS Policies
-- Supabase Dashboard -> SQL Editor -> New query -> 전체 붙여넣고 Run

create table if not exists public.trades (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  side text not null check (side in ('long', 'short')),
  entry_ts bigint not null,
  entry_price double precision not null,
  exit_ts bigint not null,
  exit_price double precision not null,
  qty integer not null default 1,
  pnl_pt double precision not null default 0,
  mfe_pt double precision,
  mae_pt double precision,
  duration_min integer not null default 1,
  session text not null default 'other',
  ema_pos text,
  tags text[] not null default '{}',
  memo text not null default '',
  chunk_entry integer,
  chunk_exit integer,
  created_at timestamptz not null default now()
);

create index if not exists idx_trades_user_entry
  on public.trades (user_id, entry_ts desc);

alter table public.trades enable row level security;

grant usage on schema public to authenticated;
grant select, insert, update, delete on public.trades to authenticated;

drop policy if exists "Users can view own trades" on public.trades;
create policy "Users can view own trades"
  on public.trades for select
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own trades" on public.trades;
create policy "Users can insert own trades"
  on public.trades for insert
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own trades" on public.trades;
create policy "Users can update own trades"
  on public.trades for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete own trades" on public.trades;
create policy "Users can delete own trades"
  on public.trades for delete
  using (auth.uid() = user_id);
