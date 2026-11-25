-- One ticket per (source message, item): a re-run of triage finds it instead of making another.
alter table tickets add column ticket_key text;
create unique index tickets_key on tickets (ticket_key);
-- The queue: queued tickets the Worker hasn't dispatched yet, and when a job started running.
alter table tickets add column dispatched_at text;
alter table tickets add column running_at text;
create index tickets_branch on tickets (target, branch);

-- Intake whose dispatch failed gets re-sent by the cron. ticket: the needs_info ticket an answer is for.
alter table messages add column dispatched_at text;
alter table messages add column ticket text;

-- One grant per run attempt, revoked when the ticket leaves running; inflight caps concurrent model calls.
alter table grants add column run_attempt text not null default '1';
alter table grants add column revoked integer not null default 0;
alter table grants add column inflight integer not null default 0;
create unique index grants_attempt on grants (run_id, run_attempt);

-- What the fix job hands publish (patch, summary), kept apart so ticket lists stay small.
create table results (
  ticket text primary key,
  body text not null
);
