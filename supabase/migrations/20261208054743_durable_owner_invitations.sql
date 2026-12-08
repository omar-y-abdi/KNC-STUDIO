-- Staff enrollment capabilities remain valid until used or revoked, including owner accounts.
create or replace function public.consume_staff_invitation(p_token_hash text)
returns uuid
language sql
security definer
set search_path to ''
as $function$
  delete from public.staff_invitations i
  where i.token_hash = p_token_hash
    and exists (
      select 1 from public.profiles p
      join auth.users u on u.id = p.id
      where p.id = i.user_id and p.account_enabled
        and ((p.role = 'barber' and p.barber_id is not null)
          or (p.role = 'owner' and p.barber_id is null))
        and u.email_confirmed_at is null
        and (u.banned_until is null or u.banned_until <= now())
    )
  returning i.user_id;
$function$;

-- Revoke on either direction of a role change, so an old barber invite cannot grant owner access.
create or replace function public.revoke_disabled_staff_invitation()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
begin
  if not new.account_enabled
    or new.role is distinct from old.role
    or new.barber_id is distinct from old.barber_id then
    delete from public.staff_invitations where user_id = new.id;
  end if;
  return new;
end;
$function$;
