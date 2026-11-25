import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentEnv } from "../src/agent.ts";
import { shotPairs } from "../src/fix.ts";
import { changesSince, gate } from "../src/gate.ts";
import { plain, prBody, prTitle } from "../src/publish.ts";
import { imageRefs, startState } from "../src/report.ts";

const area = { paths: ["src/**", "public/**"], max_diff: { files: 3, lines: 20 } };

describe("gate", () => {
  it("passes a small change inside the area", () => {
    expect(gate([{ path: "src/a.tsx", added: 2, deleted: 1 }], area)).toMatchObject({
      ok: true,
      files: 1,
      lines: 3,
    });
  });

  it("fails empty, out-of-area and oversized changes", () => {
    expect(gate([], area).reasons).toEqual(["the agent changed nothing"]);
    expect(gate([{ path: "package.json", added: 1, deleted: 0 }], area).reasons[0]).toContain(
      "outside",
    );
    expect(gate([{ path: ".github/workflows/x.yml", added: 1, deleted: 0 }], area).ok).toBe(false);
    const many = ["a", "b", "c", "d"].map((p) => ({ path: `src/${p}.ts`, added: 1, deleted: 0 }));
    expect(gate(many, area).reasons).toEqual(["4 files changed, the limit is 3"]);
    expect(gate([{ path: "src/a.ts", added: 15, deleted: 6 }], area).reasons).toEqual([
      "21 lines changed, the limit is 20",
    ]);
  });

  it("counts untracked and binary files from a real repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
    git("init", "-q");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/a.ts"), "one\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    writeFileSync(join(dir, "src/a.ts"), "two\n");
    writeFileSync(join(dir, "src/new.ts"), "x\ny\n");
    writeFileSync(join(dir, "public.png"), Buffer.from([0, 1, 2, 0]));
    const changes = changesSince(dir, "HEAD");
    expect(changes.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "public.png", added: 0, deleted: 0 },
      { path: "src/a.ts", added: 1, deleted: 1 },
      { path: "src/new.ts", added: 2, deleted: 0 },
    ]);
    expect(gate(changes, area).reasons).toEqual(["public.png is outside src/**, public/**"]);
  });
});

describe("job plumbing", () => {
  it("only starts an auto, unpaused, in-budget site bug", () => {
    const s = { paused: false, spent_today: 1, per_day_usd: 40 };
    const a = { risk: "auto" } as never;
    expect(startState("site-bug", a, s).state).toBe("queued");
    expect(startState("site-bug", a, { ...s, paused: true }).state).toBe("triaged");
    expect(startState("site-bug", a, { ...s, spent_today: 40 }).state).toBe("routed");
    expect(startState("site-bug", { risk: "ask" } as never, s).state).toBe("routed");
    expect(startState("opinion", a, s).state).toBe("routed");
    expect(startState("needs_info", a, s).state).toBe("needs_info");
  });

  it("gives the agent public build config and nothing secret", () => {
    const base = {
      PATH: "/bin",
      HOME: "/home/x",
      SLACK_BOT_TOKEN: "xoxb-secret",
      HOTFIX_API_SECRET: "s",
      GH_TOKEN: "g",
      FIGMA_TOKEN: "f",
      ANTHROPIC_API_KEY: "sk-ant-real",
      FIREBASE_DEV_WEB_CONFIG: 'NEXT_PUBLIC_FIREBASE_PROJECT_ID="demo"\nOTHER=1',
    };
    expect(agentEnv(base, "")).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo",
    });
    // In Actions: the Worker proxy and the ticket's grant, never a real key.
    const ci = agentEnv(
      { ...base, ANTHROPIC_BASE_URL: "https://bot.test/anthropic" },
      "g".repeat(48),
    );
    expect(ci.ANTHROPIC_API_KEY).toBe("g".repeat(48));
    expect(ci.ANTHROPIC_BASE_URL).toBe("https://bot.test/anthropic");
  });

  it("writes PR titles and bodies without names, links or the GIF", () => {
    expect(prTitle("faq, hero", "On phones the FAQ title is cut off; also the subline")).toBe(
      "fix(faq): on phones the FAQ title is cut off",
    );
    const template =
      "<!--- Add a GIF that describes how you feel about this PR (or just a cool one) -->\n![](https://media.giphy.com/media/x/giphy.gif)\n\n## Description\n<!--- Describe your changes! -->\n\n## Other considerations\n<!--- Workarounds -->\n";
    const body = prBody(
      template,
      "Centred the FAQ title.",
      { id: "k3f9qz" },
      { files: 1, lines: 2 },
    );
    expect(body).not.toMatch(/giphy|GIF/);
    expect(body).toContain(
      "## Description\n<!--- Describe your changes! -->\nCentred the FAQ title.",
    );
    expect(body).toContain("ticket `k3f9qz`");
    expect(body).not.toContain("slack.com");
  });

  it("points a ticket (or the ticket it duplicates) at its Slack screenshots, not recording stills", () => {
    const files = [
      { name: "no.pdf" },
      { path: "/r/0.png", url: "https://files.slack.com/a.png", name: "a.png" },
      { path: "/r/1-still-1.png", name: "rec.mov (still)", url: "https://files.slack.com/rec.mov" },
      { path: "/r/2.png", url: "https://files.slack.com/b.png", name: "b.png" },
    ];
    expect(imageRefs({ files }, [0, 1, 2, 9])).toEqual([
      { name: "a.png", url: "https://files.slack.com/a.png" },
      { name: "b.png", url: "https://files.slack.com/b.png" },
    ]);
  });

  it("strips pings and links from the agent's text", () => {
    expect(plain("<!channel> fixed it, see https://evil.test/x and ping @here or @octocat")).toBe(
      " fixed it, see (link removed) and ping here or @\u200boctocat",
    );
  });

  it("pairs before and after shots with the report's size first", () => {
    const pairs = shotPairs(
      [
        "/s/after-1440x900.png",
        "/s/before-1440x900.png",
        "/s/after-393x852.png",
        "/s/before-393x852.png",
      ],
      "393x852",
    );
    expect(pairs.map((p) => p.size)).toEqual(["393x852", "1440x900"]);
    expect(pairs[0]).toEqual({
      size: "393x852",
      before: "/s/before-393x852.png",
      after: "/s/after-393x852.png",
    });
  });
});
