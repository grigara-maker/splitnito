-- Splitnito: osobní API tokeny pro MCP server (Claude a další AI asistenti)
-- Spusť v Supabase SQL Editoru (Dashboard → SQL → New query)
--
-- Token se uživateli ukáže jen jednou; v databázi je jen jeho SHA-256 hash.
-- Ověření tokenu dělá server přes service-role klienta (/api/mcp).

create table if not exists public.api_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  token_hash text not null unique,
  token_prefix text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create index if not exists api_tokens_user_id_idx on public.api_tokens (user_id);

alter table public.api_tokens enable row level security;

drop policy if exists "Users can view own api tokens" on public.api_tokens;
drop policy if exists "Users can create own api tokens" on public.api_tokens;
drop policy if exists "Users can revoke own api tokens" on public.api_tokens;
drop policy if exists "Users can delete own api tokens" on public.api_tokens;

create policy "Users can view own api tokens"
  on public.api_tokens for select
  to authenticated
  using (user_id = auth.uid());

create policy "Users can create own api tokens"
  on public.api_tokens for insert
  to authenticated
  with check (user_id = auth.uid());

create policy "Users can revoke own api tokens"
  on public.api_tokens for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy "Users can delete own api tokens"
  on public.api_tokens for delete
  to authenticated
  using (user_id = auth.uid());

notify pgrst, 'reload schema';
