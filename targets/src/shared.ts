// What the Worker and the jobs both use. No zod or Node here: the Worker bundles this.

export const STATES = [
  "new",
  "triaged",
  "needs_info",
  "routed",
  "claimed",
  "queued",
  "running",
  "pr_open",
  "merged",
  "live",
  "closed",
  "failed",
] as const;
export type State = (typeof STATES)[number];

// Every kind shares this machine. closed is the only true end; live can still be closed for tidiness.
const NEXT: Record<State, State[]> = {
  new: ["triaged", "needs_info", "routed", "claimed", "closed"],
  triaged: ["queued", "routed", "claimed", "needs_info", "closed"],
  needs_info: ["triaged", "routed", "queued", "claimed", "closed"],
  routed: ["queued", "claimed", "closed"],
  claimed: ["queued", "closed"],
  // routed: the API path can't run (no key, or past budget), so it waits for a person.
  queued: ["running", "routed", "claimed", "closed", "failed"],
  // routed: a Claude plan ran out of usage, so it waits for someone to press again.
  running: ["pr_open", "routed", "failed", "claimed", "closed"],
  pr_open: ["running", "merged", "claimed", "closed"],
  merged: ["live", "failed", "closed"],
  live: ["closed"],
  failed: ["queued", "claimed", "closed"],
  closed: [],
};

export const OPEN_STATES: State[] = STATES.filter((s) => s !== "closed" && s !== "live");
export const isState = (s: unknown): s is State => STATES.includes(s as State);
// Same-state moves are refused, so a repeated event (two watchers, a retried webhook) posts nothing twice.
export const canMove = (from: State, to: State) => NEXT[from].includes(to);

export type Ticket = {
  id: string;
  ticket_key: string | null;
  message_id: string;
  target: string;
  area: string | null;
  kind: string;
  state: State;
  section: string | null;
  device: string | null;
  browser: string | null;
  viewport: string | null;
  summary: string;
  item: string;
  duplicate_of: string | null;
  needs_art: number;
  force: number;
  channel: string | null;
  thread_ts: string | null;
  post_ts: string | null;
  claimed_by: string | null;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_opened_at: string | null;
  preview_url: string | null;
  preview_warned: number;
  cost_usd: number;
  error: string | null;
  digested_at: string | null;
  also: string;
  inputs: string | null;
  run_id: string | null;
  dispatched_at: string | null;
  running_at: string | null;
  // subscription: started by the plan owner's own button press, on their Claude plan.
  auth: "api" | "subscription";
  plan_owner: string | null;
  created_at: string;
  updated_at: string;
};

// Slack sends message text with &, < and > as entities. Decode once on the way in, so the model and
// stored summaries hold plain text; slackText is the one escape on the way out.
export const slackDecode = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// Escapes untrusted or model-written text for Slack mrkdwn. Escaping &, < and > turns every mention
// (<!channel>, <!subteam^..>, <@U..>) and link (<https://x|y>) into plain text. Add the bot's own links after.
export const slackText = (s: string) =>
  s.replace(/—/g, "-").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
