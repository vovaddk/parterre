-- Money is integer pence everywhere. Instants are timestamptz.
create extension if not exists btree_gist;

create table venue (
  id        smallint primary key default 1 check (id = 1),
  name      text not null,
  time_zone text not null,
  currency  char(3) not null
);

create table zone (
  code char(1) primary key,
  name text not null
);

create table seat (
  id         int primary key,
  section    text not null,
  row_label  text not null,
  number     int  not null,
  zone       char(1) not null references zone,
  x          real not null,
  y          real not null,
  step_free  boolean not null default false,
  wheelchair boolean not null default false,
  unique (section, row_label, number)
);

create table production (
  id              text primary key,
  title           text not null,
  author          text not null,
  blurb           text not null,
  running_minutes int  not null check (running_minutes between 10 and 400),
  advisory        text,
  hue             text not null
);

create table staff (
  id            uuid primary key default gen_random_uuid(),
  login         text not null unique check (login = lower(login)),
  name          text not null,
  role          text not null check (role in ('box_office', 'admin', 'door')),
  password_hash text not null,
  active        boolean not null default true
);

create table performance (
  id            uuid primary key default gen_random_uuid(),
  production_id text not null references production,
  starts_at     timestamptz not null,
  status        text not null default 'on_sale' check (status in ('on_sale', 'cancelled')),
  moved_at      timestamptz,
  moved_from    timestamptz,
  cancelled_at  timestamptz,
  note          text,
  created_at    timestamptz not null default now(),
  hall_during   tstzrange not null,
  check ((status = 'cancelled') = (cancelled_at is not null)),
  -- One hall: two performances cannot need it at the same time.
  constraint hall_is_free exclude using gist (hall_during with &&) where (status = 'on_sale')
);
create index on performance (starts_at);

-- The hall is needed an hour before the start and 45 minutes after the end.
create function performance_hall_during() returns trigger language plpgsql set search_path = pg_catalog, public, pg_temp as $$
begin
  new.hall_during := tstzrange(
    new.starts_at - interval '60 minutes',
    new.starts_at + interval '45 minutes'
      + make_interval(mins => (select running_minutes from production where id = new.production_id)));
  return new;
end $$;
create trigger performance_hall_during before insert or update on performance
  for each row execute function performance_hall_during();

create table zone_price (
  performance_id uuid not null references performance,
  zone           char(1) not null references zone,
  price_minor    int not null check (price_minor between 1 and 100000),
  primary key (performance_id, zone)
);

-- One row per seat per performance. Transactions lock these rows, in seat order.
create table house_seat (
  performance_id uuid not null references performance,
  seat_id        int  not null references seat,
  zone           char(1) not null references zone,
  primary key (performance_id, seat_id)
);

create table sale_order (
  id             uuid primary key default gen_random_uuid(),
  reference      text not null unique,
  token_hash     bytea unique,
  performance_id uuid not null references performance,
  channel        text not null check (channel in ('online', 'counter')),
  status         text not null check (status in ('held', 'paid', 'released', 'refunded')),
  buyer_name     text,
  buyer_email    text,
  total_minor    int not null check (total_minor > 0),
  currency       char(3) not null,
  hold_until     timestamptz,
  created_at     timestamptz not null default now(),
  closed_at      timestamptz,
  release_reason text,
  address_key    bytea,
  sold_by        uuid references staff
);
create index on sale_order (performance_id, status);
create index on sale_order (hold_until) where status = 'held';

-- Who has a seat, and from when to when. This constraint is the promise that
-- a seat is never sold twice: overlapping ranges for one seat cannot exist.
create table claim (
  id             uuid primary key default gen_random_uuid(),
  performance_id uuid not null,
  seat_id        int  not null,
  kind           text not null check (kind in ('hold', 'sale', 'block')),
  order_id       uuid references sale_order,
  price_minor    int check (price_minor > 0),
  during         tstzrange not null,
  note           text,
  foreign key (performance_id, seat_id) references house_seat,
  check ((kind = 'block') = (order_id is null)),
  check ((kind = 'block') = (price_minor is null)),
  check (kind <> 'hold' or not upper_inf(during)),
  constraint seat_has_one_owner
    exclude using gist (performance_id with =, seat_id with =, during with &&)
);
create index on claim (order_id);

create table payment (
  id             uuid primary key default gen_random_uuid(),
  order_id       uuid not null references sale_order,
  provider       text not null,
  method         text not null check (method in ('online', 'cash', 'card')),
  status         text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  amount_minor   int not null check (amount_minor > 0),
  received_minor int check (received_minor > 0),
  currency       char(3) not null,
  provider_ref   text,
  created_at     timestamptz not null default now(),
  finished_at    timestamptz,
  next_check_at  timestamptz not null default now() + interval '1 minute',
  checks         int not null default 0,
  check ((status = 'succeeded') = (received_minor is not null))
);
create index on payment (order_id);
create unique index one_open_payment_per_order on payment (order_id) where status = 'pending';

create table refund (
  id              uuid primary key default gen_random_uuid(),
  payment_id      uuid not null references payment,
  amount_minor    int not null check (amount_minor > 0),
  reason          text not null,
  status          text not null default 'requested'
                  check (status in ('requested', 'sent', 'succeeded', 'failed')),
  requested_by    uuid references staff,
  attempts        int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error      text,
  created_at      timestamptz not null default now(),
  finished_at     timestamptz
);
create index on refund (payment_id);
create index on refund (next_attempt_at) where status in ('requested', 'sent');

create table ticket (
  id             uuid primary key default gen_random_uuid(),
  number         text not null unique,
  order_id       uuid not null references sale_order,
  payment_id     uuid not null references payment,
  claim_id       uuid not null unique references claim,
  performance_id uuid not null,
  seat_id        int  not null,
  price_minor    int  not null check (price_minor > 0),
  status         text not null default 'valid' check (status in ('valid', 'void')),
  issued_at      timestamptz not null default now(),
  voided_at      timestamptz,
  void_reason    text,
  refund_id      uuid references refund,
  foreign key (performance_id, seat_id) references house_seat,
  check ((status = 'void') = (voided_at is not null))
);
create index on ticket (order_id);
create index on ticket (payment_id);
create unique index one_valid_ticket_per_seat on ticket (performance_id, seat_id) where status = 'valid';

-- Every webhook that passed the signature check, once.
create table payment_event (
  provider    text not null,
  event_id    text not null,
  type        text not null,
  payload     jsonb not null,
  received_at timestamptz not null default now(),
  outcome     text not null default 'received',
  primary key (provider, event_id)
);

create table door_scan (
  id             uuid primary key,          -- made on the phone, so a repeated upload is harmless
  ticket_id      uuid not null references ticket,
  performance_id uuid not null references performance,
  device_id      uuid not null,
  device_name    text not null,
  staff_id       uuid not null references staff,
  -- The start the performance had when the guest came in. Moving a performance begins
  -- a new evening, and the ticket is good for it again.
  evening        timestamptz not null,
  scanned_at     timestamptz not null,      -- by the phone's clock
  received_at    timestamptz not null default clock_timestamp(),
  clock_skew_ms  int not null,              -- phone clock minus server clock
  offline        boolean not null,
  result         text not null check (result in ('admitted', 'already_used', 'void_ticket')),
  let_in         boolean not null
);
create index on door_scan (performance_id);
create index on door_scan (ticket_id);
create unique index one_admission_per_ticket on door_scan (ticket_id, evening) where result = 'admitted';

create table app_session (
  key        text primary key,
  value      text not null,
  expires_at timestamptz not null
);
create index on app_session (expires_at);

create table login_attempt (
  id          bigint generated always as identity primary key,
  login       text not null,
  address_key bytea not null,
  at          timestamptz not null default now()
);
create index on login_attempt (login, at);
create index on login_attempt (address_key, at);

create table history (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default clock_timestamp(),
  actor      text not null,
  table_name text not null,
  row_key    text not null,
  op         text not null,
  before     jsonb,
  after      jsonb
);
create index on history (table_name, row_key);
create index on history (at desc);
