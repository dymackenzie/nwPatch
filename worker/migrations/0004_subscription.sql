-- How a ticket's fix runs: api (the club's key through the proxy) or subscription (the owner's plan).
alter table tickets add column auth text not null default 'api';

-- Each press of a plan button by its owner allows exactly one subscription run.
create table presses (
  id text primary key,
  ticket text not null,
  user text not null,
  kind text not null,
  at text not null,
  used_run text
);
create index presses_ticket on presses (ticket);
