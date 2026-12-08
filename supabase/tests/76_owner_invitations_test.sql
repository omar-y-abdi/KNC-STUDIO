begin;
select plan(13);
insert into public.barbers(id,name) values ('durable-owner-invite-test','Owner Invite Test');
insert into auth.users(id,email) values
  ('76000000-0000-0000-0000-000000000001','owner-invite@example.invalid');
insert into public.profiles(id,role) values
  ('76000000-0000-0000-0000-000000000001','owner');
insert into public.staff_invitations(user_id,token_hash,created_at) values
  ('76000000-0000-0000-0000-000000000001',repeat('1',64),'2000-01-01');
select is(public.consume_staff_invitation(repeat('0',64)),null::uuid,'wrong owner token is rejected');
select is(public.consume_staff_invitation(repeat('1',64)),'76000000-0000-0000-0000-000000000001'::uuid,'decades-old owner invitation works');
select is(public.consume_staff_invitation(repeat('1',64)),null::uuid,'owner token can be used only once');

insert into public.staff_invitations(user_id,token_hash) values
  ('76000000-0000-0000-0000-000000000001',repeat('2',64));
update public.profiles set account_enabled=false where id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('2',64)),null::uuid,'disabled owner cannot redeem');
update public.profiles set account_enabled=true where id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('2',64)),null::uuid,'re-enabling cannot revive an owner invite');

insert into public.staff_invitations(user_id,token_hash) values
  ('76000000-0000-0000-0000-000000000001',repeat('3',64));
update public.profiles set role='barber',barber_id='durable-owner-invite-test' where id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('3',64)),null::uuid,'demotion revokes owner invitation');

insert into public.staff_invitations(user_id,token_hash) values
  ('76000000-0000-0000-0000-000000000001',repeat('4',64));
update public.profiles set role='owner',barber_id=null where id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('4',64)),null::uuid,'promotion revokes barber invitation');

insert into public.staff_invitations(user_id,token_hash) values
  ('76000000-0000-0000-0000-000000000001',repeat('5',64));
update public.staff_invitations set token_hash=repeat('6',64) where user_id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('5',64)),null::uuid,'replacement revokes old owner token');
update auth.users set banned_until=now()+interval '1 day' where id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('6',64)),null::uuid,'banned owner cannot redeem');
update auth.users set banned_until=null,email_confirmed_at=now() where id='76000000-0000-0000-0000-000000000001';
select is(public.consume_staff_invitation(repeat('6',64)),null::uuid,'confirmed owner cannot enroll again');
delete from public.profiles where id='76000000-0000-0000-0000-000000000001';
select is((select count(*) from public.staff_invitations where user_id='76000000-0000-0000-0000-000000000001'),0::bigint,'removing owner also removes invitation');
select ok(not has_function_privilege('anon','public.consume_staff_invitation(text)','EXECUTE'),'anonymous cannot claim directly');
select ok(not has_function_privilege('authenticated','public.consume_staff_invitation(text)','EXECUTE'),'authenticated cannot claim directly');
select * from finish();
rollback;
