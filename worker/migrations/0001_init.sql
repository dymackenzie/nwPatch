create table messages (
  id text primary key,
  channel text not null,
  ts text not null,
  thread_ts text,
  user text not null,
  text text not null default '',
  files text not null default '[]',
  target text not null,
  source text not null,
  triaged_at text,
  created_at text not null
);

create table qa_threads (
  channel text not null,
  ts text not null,
  target text not null,
  registered_by text not null,
  created_at text not null,
  primary key (channel, ts)
);

create table tickets (
  id text primary key,
  message_id text not null,
  target text not null,
  area text,
  kind text not null,
  state text not null,
  section text,
  device text,
  browser text,
  viewport text,
  summary text not null,
  item text not null default '{}',
  duplicate_of text,
  needs_art integer not null default 0,
  force integer not null default 0,
  channel text,
  thread_ts text,
  post_ts text,
  claimed_by text,
  branch text,
  pr_number integer,
  pr_url text,
  pr_opened_at text,
  preview_url text,
  preview_warned integer not null default 0,
  cost_usd real not null default 0,
  error text,
  digested_at text,
  created_at text not null,
  updated_at text not null
);

create index tickets_target_state on tickets (target, state);
create index tickets_thread on tickets (channel, thread_ts);
create index tickets_post on tickets (channel, post_ts);
create index tickets_message on tickets (message_id);
create index tickets_pr on tickets (target, pr_number);

create table settings (
  key text primary key,
  value text not null
);

create table spend (
  day text not null,
  target text not null,
  usd real not null default 0,
  primary key (day, target)
);
