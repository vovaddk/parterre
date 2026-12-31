-- Rules the application cannot break, because they are checked here.
--
-- Every function names its search path with pg_temp last. Without that, a temporary
-- table called "ticket" would be read here in place of the real one.

-- 1. States only move forward.
create function payment_moves_forward() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if old.status = 'succeeded' and (new.status, new.received_minor) is distinct from (old.status, old.received_minor) then
    raise exception 'payment % has succeeded and cannot change', old.id using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger payment_moves_forward before update on payment
  for each row execute function payment_moves_forward();

create function ticket_stays_void() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if old.status = 'void' and new.status <> 'void' then
    raise exception 'ticket % is void and cannot become valid', old.id using errcode = 'check_violation';
  end if;
  if (new.claim_id, new.payment_id, new.price_minor, new.seat_id, new.performance_id)
     is distinct from (old.claim_id, old.payment_id, old.price_minor, old.seat_id, old.performance_id) then
    raise exception 'ticket % cannot be rewritten', old.id using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger ticket_stays_void before update on ticket
  for each row execute function ticket_stays_void();

create function refund_moves_forward() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  if (new.payment_id, new.amount_minor) is distinct from (old.payment_id, old.amount_minor)
     or (old.status = 'succeeded' and new.status <> 'succeeded') then
    raise exception 'refund % cannot be rewritten', old.id using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger refund_moves_forward before update on refund
  for each row execute function refund_moves_forward();

-- 2. Received money is always explained: it equals valid tickets plus refunds.
--    Checked at COMMIT, so a transaction may pass through unbalanced steps.
create function payment_is_explained() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  pid uuid := case when tg_table_name = 'payment' then new.id
                   else (to_jsonb(new) ->> 'payment_id')::uuid end;
  p payment;
  tickets int;
  refunds int;
begin
  -- The lock makes two transactions that touch one payment take turns here.
  select * into p from payment where id = pid for update;
  select coalesce(sum(price_minor), 0) into tickets from ticket where payment_id = pid and status = 'valid';
  select coalesce(sum(amount_minor), 0) into refunds from refund where payment_id = pid;
  if tickets + refunds <> coalesce(p.received_minor, 0) then
    raise exception 'payment %: received %, tickets %, refunds %', pid, coalesce(p.received_minor, 0), tickets, refunds
      using errcode = 'check_violation', constraint = 'payment_is_explained';
  end if;
  return null;
end $$;
create constraint trigger payment_is_explained after insert or update on payment
  deferrable initially deferred for each row execute function payment_is_explained();
create constraint trigger payment_is_explained after insert or update on ticket
  deferrable initially deferred for each row execute function payment_is_explained();
create constraint trigger payment_is_explained after insert or update on refund
  deferrable initially deferred for each row execute function payment_is_explained();

-- 3. A valid ticket and an open sale of its seat always come together.
create function ticket_has_its_seat() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
declare
  cid uuid := case when tg_table_name = 'claim' then new.id
                   else (to_jsonb(new) ->> 'claim_id')::uuid end;
  open_sale boolean;
  valid_ticket boolean;
begin
  select kind = 'sale' and upper_inf(during) into open_sale from claim where id = cid for update;
  select exists (select 1 from ticket t join claim c on c.id = t.claim_id
                 where t.claim_id = cid and t.status = 'valid'
                   and t.seat_id = c.seat_id and t.performance_id = c.performance_id
                   and t.order_id = c.order_id) into valid_ticket;
  if open_sale <> valid_ticket then
    raise exception 'claim %: open sale is %, valid ticket is %', cid, open_sale, valid_ticket
      using errcode = 'check_violation', constraint = 'ticket_has_its_seat';
  end if;
  return null;
end $$;
create constraint trigger ticket_has_its_seat after insert or update on ticket
  deferrable initially deferred for each row execute function ticket_has_its_seat();
create constraint trigger ticket_has_its_seat after insert or update on claim
  deferrable initially deferred for each row when (new.kind = 'sale') execute function ticket_has_its_seat();

-- 4. History. Triggers write it as the owner; the application may only read it.
create function write_history() returns trigger language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  hidden text[] := array['password_hash', 'token_hash', 'address_key', 'buyer_name', 'buyer_email', 'next_check_at', 'checks', 'hall_during'];
  b jsonb := case when tg_op = 'INSERT' then null else to_jsonb(old) - hidden end;
  a jsonb := case when tg_op = 'DELETE' then null else to_jsonb(new) - hidden end;
  r jsonb := coalesce(a, b);
begin
  if a is not distinct from b then return null; end if;
  insert into history (actor, table_name, row_key, op, before, after)
  values (coalesce(nullif(current_setting('app.actor', true), ''), 'database:' || session_user),
          tg_table_name,
          coalesce(r ->> 'id', (r ->> 'performance_id') || '/' || coalesce(r ->> 'seat_id', r ->> 'zone')),
          tg_op, b, a);
  return null;
end $$;

create trigger write_history after insert or update or delete on performance for each row execute function write_history();
create trigger write_history after insert or update or delete on zone_price  for each row execute function write_history();
create trigger write_history after update or delete            on house_seat  for each row execute function write_history();
create trigger write_history after insert or update or delete on staff       for each row execute function write_history();
create trigger write_history after insert or update or delete on payment     for each row execute function write_history();
create trigger write_history after insert or update or delete on refund      for each row execute function write_history();
create trigger write_history after insert or update or delete on ticket      for each row execute function write_history();
create trigger write_history after update or delete            on sale_order  for each row execute function write_history();
create trigger write_history_ins after insert on claim for each row when (new.kind = 'block') execute function write_history();
create trigger write_history_upd after update on claim for each row when (new.kind = 'block') execute function write_history();

create function history_is_append_only() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  raise exception 'history cannot be changed' using errcode = 'insufficient_privilege';
end $$;
create trigger history_is_append_only before update or delete on history
  for each row execute function history_is_append_only();
create trigger history_is_append_only_truncate before truncate on history
  for each statement execute function history_is_append_only();

-- A trigger runs its function without asking for this right. Attaching the function
-- to another table does need it, and that would let a role write history of its own.
revoke execute on function
  performance_hall_during(), payment_moves_forward(), ticket_stays_void(), refund_moves_forward(),
  payment_is_explained(), ticket_has_its_seat(), write_history(), history_is_append_only()
  from public;
