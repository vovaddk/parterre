-- Rights of the application's role. Applied after every migration run.
-- :role is replaced by scripts/migrate.ts with a quoted identifier.
grant usage on schema public, fakebank to :role;
revoke all on all tables in schema public from :role;
grant select on all tables in schema public to :role;
grant insert, update on performance, zone_price, sale_order, claim, payment, refund, ticket to :role;
grant insert on house_seat, payment_event, door_scan, login_attempt to :role;
grant update on house_seat to :role;
grant update (outcome) on payment_event to :role;
grant insert, update, delete on app_session to :role;
grant delete on login_attempt to :role;
grant update (let_in, offline) on door_scan to :role;
grant select, insert, update, delete on all tables in schema fakebank to :role;
-- The application has no use for temporary tables.
do $$ begin execute format('revoke temporary on database %I from public', current_database()); end $$;
