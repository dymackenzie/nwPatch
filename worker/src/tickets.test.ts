import { describe, expect, it } from "vitest";
import { canMove, isState, OPEN_STATES, STATES } from "./tickets.ts";

describe("ticket state machine", () => {
  it("walks the happy path for a site bug", () => {
    const path = [
      "new",
      "triaged",
      "queued",
      "running",
      "pr_open",
      "merged",
      "live",
      "closed",
    ] as const;
    path.slice(1).forEach((to, i) => {
      expect(canMove(path[i] as (typeof path)[number], to)).toBe(true);
    });
  });

  it("lets a follow-up rerun an open PR and a retry requeue a failure", () => {
    expect(canMove("pr_open", "running")).toBe(true);
    expect(canMove("failed", "queued")).toBe(true);
  });

  it("routes opinions and lets Fix it anyway queue them", () => {
    expect(canMove("triaged", "routed")).toBe(true);
    expect(canMove("routed", "queued")).toBe(true);
  });

  it("refuses skips and anything out of closed", () => {
    expect(canMove("new", "pr_open")).toBe(false);
    expect(canMove("triaged", "merged")).toBe(false);
    expect(canMove("live", "running")).toBe(false);
    for (const s of STATES) if (s !== "closed") expect(canMove("closed", s)).toBe(false);
  });

  it("lets a lead claim or close from any open state", () => {
    for (const s of OPEN_STATES) {
      expect(canMove(s, "closed")).toBe(true);
      if (!["merged", "claimed"].includes(s)) expect(canMove(s, "claimed")).toBe(true);
    }
  });

  it("knows its states", () => {
    expect(isState("pr_open")).toBe(true);
    expect(isState("done")).toBe(false);
  });
});
