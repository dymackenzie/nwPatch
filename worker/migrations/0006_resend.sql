-- How many times the cron has re-sent a message whose triage never finished (at most 3).
alter table messages add column resent integer not null default 0;
