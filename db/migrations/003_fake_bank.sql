-- The pretend bank keeps its own books. The box office never reads this schema;
-- it learns about payments only through the provider interface and webhooks.
create schema fakebank;

create table fakebank.checkout (
  id           text primary key,
  payment_id   uuid not null unique,   -- the merchant's id, used as the idempotency key
  amount_minor int not null,
  currency     char(3) not null,
  description  text not null,
  return_url   text not null,
  status       text not null default 'open' check (status in ('open', 'paid', 'declined', 'expired')),
  created_at   timestamptz not null default now()
);

create table fakebank.refund (
  refund_id    uuid primary key,       -- the merchant's id, used as the idempotency key
  checkout_id  text not null references fakebank.checkout,
  amount_minor int not null,
  created_at   timestamptz not null default now()
);

create table fakebank.delivery (
  id           bigint generated always as identity primary key,
  event_id     text not null,
  body         text not null,
  send_at      timestamptz not null default now(),
  attempts     int not null default 0,
  delivered_at timestamptz,
  lost         boolean not null default false
);
create index on fakebank.delivery (send_at) where delivered_at is null and not lost;
