import type { Area, Target } from "./schema.ts";

// No zod in here: the Worker imports this and nothing else at runtime.
export const baseBranch = (t: Target) =>
  t.phase === "live" ? t.branches.prod : t.branches.staging;
export const siteUrl = (t: Target, a: Area) => (t.phase === "live" ? a.urls.prod : a.urls.staging);
export const targetForChannel = (targets: Target[], channel: string) =>
  targets.find((t) => t.slack.channels.includes(channel));
export const isLead = (t: Target, user: string) => t.slack.leads.includes(user);
// risk never: tickets only. No fix or follow-up job, whatever the state, force flag or button.
export const fixesOff = (t: Target, area: string | null) =>
  (t.areas.find((a) => a.id === area) ?? t.areas[0])?.risk === "never";
