import { describe, expect, it } from "vitest";
import { baseBranch } from "./helpers.ts";
import { loadTargets } from "./load.ts";
import { parseTargets, targetSchema } from "./schema.ts";

const nwhacks = () =>
  structuredClone(loadTargets()[0]) as Record<string, unknown> &
    ReturnType<typeof loadTargets>[number];

describe("targets registry", () => {
  it("loads the shipped targets", () => {
    const ts = loadTargets();
    expect(ts.map((t) => t.id)).toContain("nwhacks-2027");
    expect(ts[0]?.areas[0]?.build.checks).toEqual(["pnpm run lint", "pnpm run test"]);
  });

  it("rejects unknown keys, bad enums and bad repos", () => {
    expect(targetSchema.safeParse({ ...nwhacks(), surprise: 1 }).success).toBe(false);
    expect(targetSchema.safeParse({ ...nwhacks(), phase: "beta" }).success).toBe(false);
    expect(targetSchema.safeParse({ ...nwhacks(), repo: "not a repo" }).success).toBe(false);
    expect(targetSchema.safeParse({ ...nwhacks(), runner: "actions-private" }).success).toBe(false);
  });

  it("allows TBD placeholders but not junk ids", () => {
    const t = nwhacks();
    t.slack = { channels: ["C0123ABCD"], leads: ["U0123ABCD", "SLACK_IDS_TBD"] };
    expect(targetSchema.safeParse(t).success).toBe(true);
    t.slack = { channels: ["#hotfix"], leads: [] };
    expect(targetSchema.safeParse(t).success).toBe(false);
  });

  it("rejects duplicate ids and shared channels", () => {
    const a = { ...nwhacks(), slack: { channels: ["C0123ABCD"], leads: [] } };
    expect(() => parseTargets([a, a])).toThrow(/duplicate/);
    expect(() => parseTargets([a, { ...a, id: "other" }])).toThrow(/channel/);
  });

  it("picks the base branch from the phase", () => {
    const t = targetSchema.parse(nwhacks());
    expect(baseBranch(t)).toBe("nwhacks2027_dev");
    expect(baseBranch({ ...t, phase: "live" })).toBe("nwhacks2027_main");
  });
});
