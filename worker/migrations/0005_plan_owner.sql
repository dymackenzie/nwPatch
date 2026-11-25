-- Whose Claude plan ran the ticket's last run on a plan (the presser, checked when the run claimed it).
alter table tickets add column plan_owner text;
