-- What the fix job may fetch (written by the prepare job), and earlier reports folded into a ticket.
alter table tickets add column inputs text;
alter table tickets add column also text not null default '[]';
alter table tickets add column run_id text;

-- Per-ticket grants the Worker mints for a verified GitHub OIDC token. The hash is of the token.
create table grants (
  hash text primary key,
  ticket text not null,
  run_id text not null,
  expires integer not null,
  cap real not null,
  spent real not null default 0,
  uploads_left integer not null default 12
);

-- One ticket per workflow run, so an agent can't use its run's OIDC token to grab another ticket.
create table runs (
  run_id text primary key,
  ticket text not null
);
