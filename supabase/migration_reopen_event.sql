-- Spusťte po migration_roles_receipts.sql.
begin;

-- Úpravy otevřených akcí a jejich uzavření zůstávají beze změny.
create or replace function public.guard_event_reopening()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.status = 'closed' and new.status = 'active'
     and current_user = 'authenticated' and not public.is_company_admin() then
    raise exception 'Akci může znovu otevřít jen správce firmy.' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_event_reopening on public.events;
create trigger guard_event_reopening before update of status on public.events
  for each row execute function public.guard_event_reopening();

drop policy if exists "Only company admins can delete settlements" on public.settlements;
create policy "Only company admins can delete settlements"
  on public.settlements as restrictive for delete to authenticated
  using (public.is_company_admin());

-- Přes přímé API si člen nesmí změnit roli ani firmu.
drop policy if exists "Keep profile membership" on public.profiles;
create policy "Keep profile membership"
  on public.profiles as restrictive for update to authenticated
  with check (
    company_id = public.current_company_id()
    and (role = 'company') = public.is_company_admin()
  );

commit;
