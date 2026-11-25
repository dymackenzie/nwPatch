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
  queued: ["running", "claimed", "closed", "failed"],
  running: ["pr_open", "failed", "claimed", "closed"],
  pr_open: ["running", "merged", "claimed", "closed"],
  merged: ["live", "failed", "closed"],
  live: ["closed"],
  failed: ["queued", "claimed", "closed"],
  closed: [],
};

export const OPEN_STATES: State[] = STATES.filter((s) => s !== "closed" && s !== "live");

export const isState = (s: unknown): s is State => STATES.includes(s as State);

export function canMove(from: State, to: State) {
  return from === to || NEXT[from].includes(to);
}
