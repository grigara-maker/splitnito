-- Hromadné vyrovnání: jedna platba (nebo zápočet) za víc akcí mezi dvěma uživateli.
-- Spusťte v Supabase SQL Editoru (idempotentní).
--
-- Princip:
--   * Platby jednotlivých akcí zůstávají v settlements.summary_data.transfers.
--   * Hromadná platba (bulk_payments) jen seskupí několik čekajících převodů
--     mezi stejnými dvěma lidmi, vzájemné dluhy započte a vznikne jedna částka.
--   * Všechny změny dělají funkce níže v jedné transakci se zamčenými řádky:
--     částky i směry čtou přímo z databáze a výsledek musí přesně sedět
--     s částkou, kterou uživatel viděl. Nic se nepočítá „naslepo“ z klienta.

create table if not exists public.bulk_payments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  from_user_id uuid references public.profiles (id) on delete set null,
  to_user_id uuid references public.profiles (id) on delete set null,
  from_name text not null,
  to_name text not null,
  to_iban text,
  -- Čistá částka po započtení (0 = čistý zápočet bez převodu peněz)
  amount numeric(12, 2) not null check (amount >= 0),
  -- Snímek převodů: [{settlementId, eventId, eventName, transferId,
  --                   fromUserId, toUserId, amount}]
  items jsonb not null,
  status text not null default 'sent'
    check (status in ('sent', 'confirmed', 'cancelled')),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid references public.profiles (id) on delete set null
);

create index if not exists bulk_payments_company_idx
  on public.bulk_payments (company_id, created_at desc);

alter table public.bulk_payments enable row level security;

drop policy if exists "Members can view company bulk payments" on public.bulk_payments;
create policy "Members can view company bulk payments"
  on public.bulk_payments for select
  using (company_id = public.current_company_id());

-- Zápis jen přes funkce níže (security definer + vlastní kontroly).

-- ---------------------------------------------------------------------------
-- Pomocná: přepočet allPaid ve vyúčtování
create or replace function public._settlement_all_paid(p_summary jsonb)
returns boolean
language sql
immutable
as $$
  select not exists (
    select 1
    from jsonb_array_elements(coalesce(p_summary -> 'transfers', '[]'::jsonb)) t
    where coalesce(t ->> 'status', 'pending') <> 'confirmed'
  )
$$;

-- ---------------------------------------------------------------------------
-- Vytvoření hromadné platby. Volá ji plátce (nebo kdokoli z dvojice při
-- čistém zápočtu 0 Kč). p_items = [{settlementId, transferId}, ...]
-- p_expected_amount = částka, kterou uživatel viděl a zaplatil.
create or replace function public.bulk_payment_create(
  p_counterparty uuid,
  p_items jsonb,
  p_expected_amount numeric
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_company uuid;
  v_me_profile record;
  v_other record;
  v_item jsonb;
  v_settlement record;
  v_idx int;
  v_t jsonb;
  v_net numeric := 0;
  v_snapshot jsonb := '[]'::jsonb;
  v_id uuid := gen_random_uuid();
  v_seen text[] := array[]::text[];
  v_key text;
begin
  if v_me is null then
    raise exception 'NOT_AUTHENTICATED';
  end if;

  select id, company_id, name, role into v_me_profile
  from profiles where id = v_me;
  if not found or v_me_profile.role <> 'member' then
    raise exception 'NOT_MEMBER';
  end if;
  v_company := v_me_profile.company_id;

  select id, company_id, name, iban into v_other
  from profiles where id = p_counterparty;
  if not found or v_other.company_id <> v_company or v_other.id = v_me then
    raise exception 'BAD_COUNTERPARTY';
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) = 0 then
    raise exception 'NO_ITEMS';
  end if;

  -- Zamkni všechna dotčená vyúčtování v pevném pořadí (žádné deadlocky)
  perform 1
  from settlements s
  where s.id in (
    select (x ->> 'settlementId')::uuid from jsonb_array_elements(p_items) x
  )
  order by s.id
  for update;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_key := (v_item ->> 'settlementId') || ':' || (v_item ->> 'transferId');
    if v_key = any (v_seen) then
      raise exception 'DUPLICATE_ITEM';
    end if;
    v_seen := v_seen || v_key;

    select s.id, s.summary_data, e.id as event_id, e.name as event_name,
           e.company_id, e.status
      into v_settlement
    from settlements s
    join events e on e.id = s.event_id
    where s.id = (v_item ->> 'settlementId')::uuid;

    if not found or v_settlement.company_id <> v_company
       or v_settlement.status <> 'closed' then
      raise exception 'SETTLEMENT_NOT_FOUND';
    end if;

    select (t.ord - 1)::int into v_idx
    from jsonb_array_elements(v_settlement.summary_data -> 'transfers')
      with ordinality as t(val, ord)
    where t.val ->> 'id' = v_item ->> 'transferId';

    if v_idx is null then
      raise exception 'TRANSFER_NOT_FOUND';
    end if;

    v_t := v_settlement.summary_data -> 'transfers' -> v_idx;

    if coalesce(v_t ->> 'status', 'pending') <> 'pending'
       or nullif(v_t ->> 'batchId', '') is not null then
      raise exception 'STALE';
    end if;

    if (v_t ->> 'fromUserId')::uuid = v_me
       and (v_t ->> 'toUserId')::uuid = p_counterparty then
      v_net := v_net + (v_t ->> 'amount')::numeric;
    elsif (v_t ->> 'fromUserId')::uuid = p_counterparty
       and (v_t ->> 'toUserId')::uuid = v_me then
      v_net := v_net - (v_t ->> 'amount')::numeric;
    else
      raise exception 'TRANSFER_NOT_IN_PAIR';
    end if;

    v_snapshot := v_snapshot || jsonb_build_array(jsonb_build_object(
      'settlementId', v_settlement.id,
      'eventId', v_settlement.event_id,
      'eventName', v_settlement.event_name,
      'transferId', v_t ->> 'id',
      'fromUserId', v_t ->> 'fromUserId',
      'toUserId', v_t ->> 'toUserId',
      'amount', (v_t ->> 'amount')::numeric
    ));

    update settlements
    set summary_data = jsonb_set(
          summary_data,
          array['transfers', v_idx::text],
          v_t || jsonb_build_object('status', 'sent', 'batchId', v_id)
        )
    where id = v_settlement.id;
  end loop;

  v_net := round(v_net, 2);

  if v_net < 0 then
    raise exception 'NET_NEGATIVE';
  end if;
  if v_net <> round(p_expected_amount, 2) then
    raise exception 'AMOUNT_MISMATCH';
  end if;

  -- allPaid po úpravách (převody jsou nově „sent“ → false)
  update settlements
  set summary_data = jsonb_set(
        summary_data, '{allPaid}', to_jsonb(public._settlement_all_paid(summary_data))
      )
  where id in (
    select (x ->> 'settlementId')::uuid from jsonb_array_elements(p_items) x
  );

  insert into bulk_payments (
    id, company_id, from_user_id, to_user_id, from_name, to_name, to_iban,
    amount, items, status
  ) values (
    v_id, v_company, v_me, p_counterparty, v_me_profile.name, v_other.name,
    v_other.iban, v_net, v_snapshot, 'sent'
  );

  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Potvrzení přijetí (příjemce). Vrací ID akcí, které jsou tím kompletně
-- zaplacené (kvůli souhrnným e-mailům).
create or replace function public.bulk_payment_confirm(p_id uuid)
returns uuid[]
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_payment record;
  v_item jsonb;
  v_summary jsonb;
  v_idx int;
  v_t jsonb;
  v_done uuid[] := array[]::uuid[];
  v_sid uuid;
begin
  select * into v_payment from bulk_payments where id = p_id for update;
  if not found or v_payment.company_id <> public.current_company_id() then
    raise exception 'PAYMENT_NOT_FOUND';
  end if;
  if v_payment.to_user_id is distinct from v_me then
    raise exception 'NOT_RECIPIENT';
  end if;
  if v_payment.status = 'confirmed' then
    return v_done;
  end if;
  if v_payment.status <> 'sent' then
    raise exception 'STALE';
  end if;

  perform 1
  from settlements s
  where s.id in (
    select (x ->> 'settlementId')::uuid from jsonb_array_elements(v_payment.items) x
  )
  order by s.id
  for update;

  for v_item in select * from jsonb_array_elements(v_payment.items) loop
    v_sid := (v_item ->> 'settlementId')::uuid;
    select summary_data into v_summary from settlements where id = v_sid;
    if not found then
      raise exception 'SETTLEMENT_NOT_FOUND';
    end if;

    select (t.ord - 1)::int into v_idx
    from jsonb_array_elements(v_summary -> 'transfers') with ordinality as t(val, ord)
    where t.val ->> 'id' = v_item ->> 'transferId';

    if v_idx is null then
      raise exception 'TRANSFER_NOT_FOUND';
    end if;

    v_t := v_summary -> 'transfers' -> v_idx;
    if v_t ->> 'batchId' is distinct from p_id::text
       or coalesce(v_t ->> 'status', 'pending') <> 'sent' then
      raise exception 'STALE';
    end if;

    v_summary := jsonb_set(
      v_summary,
      array['transfers', v_idx::text],
      v_t || jsonb_build_object('status', 'confirmed')
    );
    v_summary := jsonb_set(
      v_summary, '{allPaid}', to_jsonb(public._settlement_all_paid(v_summary))
    );

    update settlements set summary_data = v_summary where id = v_sid;

    if public._settlement_all_paid(v_summary) then
      v_done := v_done || (v_item ->> 'eventId')::uuid;
    end if;
  end loop;

  update bulk_payments
  set status = 'confirmed', confirmed_at = now()
  where id = p_id;

  return v_done;
end;
$$;

-- ---------------------------------------------------------------------------
-- Zrušení (kdokoli z dvojice, dokud není potvrzeno): převody se vrátí
-- do stavu „čeká na platbu“ a jdou znovu platit jednotlivě nebo hromadně.
create or replace function public.bulk_payment_cancel(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me uuid := auth.uid();
  v_payment record;
  v_item jsonb;
  v_summary jsonb;
  v_idx int;
  v_t jsonb;
  v_sid uuid;
begin
  select * into v_payment from bulk_payments where id = p_id for update;
  if not found or v_payment.company_id <> public.current_company_id() then
    raise exception 'PAYMENT_NOT_FOUND';
  end if;
  if v_me is null or (v_payment.from_user_id is distinct from v_me
                      and v_payment.to_user_id is distinct from v_me) then
    raise exception 'NOT_PARTICIPANT';
  end if;
  if v_payment.status <> 'sent' then
    raise exception 'STALE';
  end if;

  perform 1
  from settlements s
  where s.id in (
    select (x ->> 'settlementId')::uuid from jsonb_array_elements(v_payment.items) x
  )
  order by s.id
  for update;

  for v_item in select * from jsonb_array_elements(v_payment.items) loop
    v_sid := (v_item ->> 'settlementId')::uuid;
    select summary_data into v_summary from settlements where id = v_sid;
    -- Akce mohla být mezitím smazaná — pak není co vracet
    continue when not found;

    select (t.ord - 1)::int into v_idx
    from jsonb_array_elements(v_summary -> 'transfers') with ordinality as t(val, ord)
    where t.val ->> 'id' = v_item ->> 'transferId';

    continue when v_idx is null;

    v_t := v_summary -> 'transfers' -> v_idx;
    continue when v_t ->> 'batchId' is distinct from p_id::text;

    v_summary := jsonb_set(
      v_summary,
      array['transfers', v_idx::text],
      (v_t - 'batchId') || jsonb_build_object('status', 'pending')
    );
    v_summary := jsonb_set(
      v_summary, '{allPaid}', to_jsonb(public._settlement_all_paid(v_summary))
    );

    update settlements set summary_data = v_summary where id = v_sid;
  end loop;

  update bulk_payments
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_me
  where id = p_id;
end;
$$;

revoke all on function public.bulk_payment_create(uuid, jsonb, numeric) from public, anon;
revoke all on function public.bulk_payment_confirm(uuid) from public, anon;
revoke all on function public.bulk_payment_cancel(uuid) from public, anon;
grant execute on function public.bulk_payment_create(uuid, jsonb, numeric) to authenticated;
grant execute on function public.bulk_payment_confirm(uuid) to authenticated;
grant execute on function public.bulk_payment_cancel(uuid) to authenticated;
