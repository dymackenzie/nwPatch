import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageLimit } from "../src/agent.ts";
import { prepare } from "../src/fix.ts";
import { ask } from "../src/model.ts";
import { identity, publish, resetText } from "../src/publish.ts";
import { report } from "../src/report.ts";
import { watch } from "../src/watch.ts";

// No real browser in these tests; the screenshot tool has its own.
vi.mock("../src/shot.ts", () => ({
  shot: async () => ({}),
  measure: async () => ({ found: false, pageHeight: 0 }),
}));

// One fake for the Worker API, Slack, GitHub and Anthropic. Each test fills in the routes it needs.
type Call = { method: string; url: string; body: unknown; headers: Headers };
type Route = (c: Call) => Response | undefined;
let calls: Call[] = [];
let routes: Route[] = [];
const on = (method: string, pattern: RegExp, reply: (c: Call) => unknown, status = 200) =>
  routes.push((c) =>
    c.method === method && pattern.test(c.url)
      ? reply(c) instanceof Response
        ? (reply(c) as Response)
        : Response.json(reply(c), { status })
      : undefined,
  );
const sent = (method: string, pattern: RegExp) =>
  calls.filter((c) => c.method === method && pattern.test(c.url));
const slackArgs = (c: Call) => Object.fromEntries(new URLSearchParams(String(c.body)));

beforeEach(() => {
  calls = [];
  routes = [];
  Object.assign(process.env, {
    WORKER_URL: "https://bot.test",
    HOTFIX_API_SECRET: "api",
    SLACK_BOT_TOKEN: "xoxb-test",
    GH_TOKEN: "ghs_test",
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      typeof init?.body === "string"
        ? init.body.startsWith("{")
          ? JSON.parse(init.body)
          : init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : undefined;
    const c = { method: init?.method ?? "GET", url, body, headers: new Headers(init?.headers) };
    calls.push(c);
    for (const r of routes) {
      const res = r(c);
      if (res) return res;
    }
    if (url.startsWith("https://slack.com/api/"))
      return Response.json({ ok: true, ts: "999.000", permalink: "https://slack.test/p" });
    return new Response("not mocked", { status: 500 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const ticket = (over: Record<string, unknown> = {}) => ({
  id: "abc123",
  message_id: "C0QA-100.000",
  target: "nwhacks-2027",
  area: "site",
  kind: "site-bug",
  state: "queued",
  section: "faq",
  device: "phone",
  browser: null,
  viewport: "393x852",
  summary: "faq title cut off",
  item: JSON.stringify({ image_files: [{ name: "a.png", url: "https://files.slack.com/a.png" }] }),
  force: 0,
  needs_art: 0,
  channel: "C0HOTFIX",
  thread_ts: "200.000",
  post_ts: "200.000",
  branch: null,
  pr_number: null,
  pr_url: null,
  pr_opened_at: null,
  preview_url: null,
  preview_warned: 0,
  also: "[]",
  inputs: null,
  updated_at: new Date().toISOString(),
  ...over,
});

describe("report", () => {
  function dir(items: unknown[], extra: Record<string, unknown> = {}) {
    const d = mkdtempSync(join(tmpdir(), "report-"));
    writeFileSync(
      join(d, "report.json"),
      JSON.stringify({
        message_id: "C0QA-100.000",
        channel: "C0QA",
        ts: "100.000",
        thread_ts: "50.000",
        user: "U0MEMBER01",
        target: "nwhacks-2027",
        ticket: null,
        text: "t",
        author: "member-1",
        is_lead: false,
        files: [],
        context: [],
        ...extra,
      }),
    );
    writeFileSync(
      join(d, "items.json"),
      JSON.stringify({ items, actions: [], status_question: false, cost: 0 }),
    );
    writeFileSync(join(d, "open.json"), "[]");
    return d;
  }
  const item = (over: Record<string, unknown> = {}) => ({
    kind: "site-bug",
    area: null,
    section: "faq",
    sections: ["faq"],
    device: "phone",
    browser: null,
    viewport_words: null,
    viewport: "393x852",
    state: null,
    summary: "<!channel> faq cut off",
    images: [],
    duplicate_of: null,
    question: null,
    same_cause: null,
    ...over,
  });

  it("creates keyed tickets, posts them escaped, and reacts on the source", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on(
      "POST",
      /\/api\/tickets$/,
      (c) => {
        const b = c.body as { state: string; summary: string; kind: string };
        return {
          ...ticket({ state: b.state, summary: b.summary, kind: b.kind, post_ts: null }),
          created: true,
        };
      },
      201,
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(
      dir([
        item(),
        item({
          kind: "design",
          section: "hero",
          sections: ["hero"],
          summary: "lights behind shelf",
        }),
      ]),
    );

    const creates = sent("POST", /\/api\/tickets$/).map(
      (c) => c.body as { ticket_key: string; kind: string },
    );
    expect(creates.map((b) => b.ticket_key)).toEqual(["C0QA-100.000#0", "C0QA-100.000#1"]);
    // The design item never got its check, so it went to the leads.
    expect(creates[1]?.kind).toBe("opinion");
    const posts = sent("POST", /chat\.postMessage/).map(slackArgs);
    expect(posts[0]?.blocks).toContain("&lt;!channel&gt; faq cut off");
    expect(posts[0]?.blocks).not.toContain("<!channel>");
    expect(posts[1]?.blocks).toContain("Design check unavailable");
    expect(sent("POST", /reactions\.add/).map(slackArgs)[0]?.name).toBe("robot_face");
  });

  it("shows a reporter's Q&A as Q&A, escaped once", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on(
      "POST",
      /\/api\/tickets$/,
      (c) => ({
        ...ticket({ summary: (c.body as { summary: string }).summary, post_ts: null }),
        created: true,
      }),
      201,
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item({ summary: "Q&A link on Home -> FAQ is dead" })]));
    const blocks = String(sent("POST", /chat\.postMessage/).map(slackArgs)[0]?.blocks);
    expect(blocks).toContain("Q&amp;A link on Home -&gt; FAQ is dead");
    expect(blocks).not.toContain("&amp;amp;");
  });

  it("posts nothing again when a re-run finds the tickets it already made", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("POST", /\/api\/tickets$/, () => ({ ...ticket(), created: false }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item()]));
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
    expect(sent("POST", /reactions\.add/)).toEqual([]);
  });

  it("updates the needs_info ticket an answer belongs to instead of opening another", async () => {
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "needs_info" }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(dir([item()], { ticket: "abc123" }));
    expect(sent("POST", /\/api\/tickets$/)).toEqual([]);
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({ state: "queued" });
  });

  it("only announces a lead's close when the Worker took it", async () => {
    const d = dir([], { is_lead: true });
    writeFileSync(
      join(d, "items.json"),
      JSON.stringify({
        items: [],
        actions: [{ action: "close", ticket: "abc123", note: "done" }],
        status_question: false,
        cost: 0,
      }),
    );
    on("GET", /\/api\/tickets\/abc123$/, () => ticket());
    on("PATCH", /\/api\/tickets\/abc123$/, () => ({ error: "nope" }), 409);
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("POST", /\/api\/messages\/.+\/triaged$/, () => new Response(null, { status: 204 }));
    await report(d);
    expect(
      sent("POST", /chat\.postMessage/)
        .map(slackArgs)
        .some((a) => String(a.text).includes("Closed")),
    ).toBe(false);
  });
});

describe("prepare", () => {
  it("marks a paused ticket failed with the reason instead of starting", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket());
    on("GET", /\/api\/state\//, () => ({ paused: true, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    expect(await prepare("abc123")).toBeNull();
    expect(sent("PATCH", /\/api\/tickets\/abc123$/).map((c) => c.body)).toEqual([
      { state: "failed", error: "the bot is paused" },
    ]);
  });

  it("leaves inputs with Slack file links and their hashes, never the bytes", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket());
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 0, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: "nwhacks-2027",
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({
      ok: true,
      messages: [{ ts: "100.000", text: "the faq title is cut off" }],
    }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1, 2, 3])));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("PUT", /\/api\/tickets\/abc123\/inputs$/, () => new Response(null, { status: 204 }));
    const inputs = await prepare("abc123");
    const put = sent("PUT", /\/inputs$/)[0]?.body as {
      files: { url: string }[];
      hashes: string[];
      branch: string;
      mode: string;
    };
    expect(put.mode).toBe("fix");
    expect(put.files).toEqual([
      { name: "a.png", source: "slack", url: "https://files.slack.com/a.png" },
    ]);
    expect(put.hashes).toEqual([
      "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    ]);
    expect(put.branch).toMatch(/^hotfix\/faq-faq-title-cut-off-abc123$/);
    expect(inputs?.text).toBe("the faq title is cut off");
  });
});

describe("prepare on the owner's plan", () => {
  afterEach(() => {
    delete process.env.GITHUB_RUN_ID;
  });

  it("refuses without an unused press, and never asks for a ticket that isn't a plan ticket", async () => {
    process.env.GITHUB_RUN_ID = "555";
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "api" }));
    expect(await prepare("abc123", undefined, "subscription")).toBeNull();
    expect(sent("POST", /claim-press/)).toEqual([]);
    routes = [];
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "subscription" }));
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({}), 409);
    expect(await prepare("abc123", undefined, "subscription")).toBeNull();
    expect(sent("POST", /claim-press/).at(-1)?.body).toEqual({ run_id: "555", kind: "fix" });
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)).toEqual([]);
  });

  it("goes ahead with a press, past an API budget that's used up", async () => {
    process.env.GITHUB_RUN_ID = "556";
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "subscription" }));
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({ owner: "U0OWNER002" }));
    on("GET", /\/api\/state\//, () => ({ paused: false, spent_today: 99, per_day_usd: 40 }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket({ state: "running" }));
    on("GET", /\/api\/messages\//, () => ({
      channel: "C0QA",
      ts: "100.000",
      thread_ts: null,
      user: "U1",
      target: "nwhacks-2027",
      ticket: null,
    }));
    on("POST", /conversations\.history/, () => ({
      ok: true,
      messages: [{ ts: "100.000", text: "t" }],
    }));
    on("POST", /conversations\.replies/, () => ({ ok: true, messages: [] }));
    on("GET", /files\.slack\.com\/a\.png/, () => new Response(new Uint8Array([1])));
    on("PUT", /\/inputs$/, () => new Response(null, { status: 204 }));
    const r = await prepare("abc123", undefined, "subscription");
    // The plan is the presser's, as the Worker reported it.
    expect(r?.plan_owner).toBe("U0OWNER002");
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({ state: "running" });
  });

  it("refuses an owner id that isn't a plain Slack user id", async () => {
    process.env.GITHUB_RUN_ID = "557";
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ auth: "subscription" }));
    on("POST", /\/api\/tickets\/abc123\/claim-press$/, () => ({ owner: "U0OWNER002-evil" }));
    expect(await prepare("abc123", undefined, "subscription")).toBeNull();
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)).toEqual([]);
  });
});

describe("publish", () => {
  function checkout() {
    const d = mkdtempSync(join(tmpdir(), "publish-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: d });
    git("init", "-q", "-b", "nwhacks2027_dev");
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, "src/a.ts"), "one\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    git("update-ref", "refs/remotes/origin/nwhacks2027_dev", "HEAD");
    return d;
  }
  const inputs = JSON.stringify({ mode: "fix", base: "nwhacks2027_dev", hashes: [] });

  it("fails the ticket on a result that doesn't validate", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => new Response(JSON.stringify({ patch: 5 })));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({
      state: "failed",
      error: "the fix job didn't hand back a result",
    });
  });

  it("gates the patch again on its own VM and refuses one the agent's gate let through", async () => {
    const patch =
      "diff --git a/.github/x.yml b/.github/x.yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/x.yml\n@@ -0,0 +1 @@\n+on: push\n";
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on(
      "GET",
      /\/api\/tickets\/abc123\/result$/,
      () =>
        new Response(
          JSON.stringify({
            patch,
            summary: "done",
            agent_ok: true,
            agent_error: null,
            gate_ok: true,
            gate_reasons: [],
          }),
        ),
    );
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({
      state: "failed",
      error: ".github/x.yml is a dot path",
    });
    expect(sent("POST", /api\.github\.com/)).toEqual([]);
  });

  const limited = (resets: string | null) =>
    new Response(
      JSON.stringify({
        patch: "",
        summary: "",
        agent_ok: false,
        agent_error: "usage limit",
        agent_limit: { resets },
        gate_ok: false,
        gate_reasons: [],
      }),
    );

  it("leaves a fix waiting with the buttons when the presser's plan hits its limit", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({
        state: "running",
        branch: "hotfix/x-abc123",
        inputs,
        auth: "subscription",
        plan_owner: "U0OWNER002",
      }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited("epoch:1764612000"));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /users\.info/, () => ({ ok: true, user: { profile: { display_name: "Sam" } } }));
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      state: "routed",
      error: "usage limit",
    });
    const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
    expect(msg?.text).toBe(
      "Sam's Claude plan hit its usage limit. It resets <!date^1764612000^{date_short_pretty} at {time}|later>. Press again later, or use your own plan.",
    );
    expect(msg?.blocks).toContain("fix_subscription");
    expect(msg?.blocks).toContain("fix_anyway");
  });

  it("puts a follow-up back on its PR with the follow-up button, and quotes the reset words escaped", async () => {
    const followInputs = JSON.stringify({ mode: "followup", base: "nwhacks2027_dev", hashes: [] });
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({
        state: "running",
        branch: "hotfix/x-abc123",
        pr_number: 5,
        inputs: followInputs,
        auth: "subscription",
        plan_owner: "U0OWNER002",
      }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited("3pm <!here>"));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    on("POST", /users\.info/, () => ({ ok: true, user: { real_name: "Sam Lee" } }));
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      state: "pr_open",
      error: "usage limit",
    });
    const msg = sent("POST", /chat\.postMessage/).map(slackArgs)[0];
    expect(msg?.text).toContain("It resets 3pm &lt;!here&gt;.");
    expect(msg?.blocks).toContain("followup_subscription");
  });

  it("treats a limit on an API run as an ordinary failure", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "running", branch: "hotfix/x-abc123", inputs }),
    );
    on("GET", /\/api\/tickets\/abc123\/result$/, () => limited(null));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await publish("abc123", checkout());
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toMatchObject({ state: "failed" });
  });

  it("reads Claude Code's limit messages, with and without a reset time", () => {
    expect(usageLimit("Claude AI usage limit reached|1764612000")).toEqual({
      resets: "epoch:1764612000",
    });
    expect(usageLimit("You've hit your limit · resets 3pm (America/Vancouver)")).toEqual({
      resets: "3pm (America/Vancouver)",
    });
    expect(usageLimit("Usage limit reached for today")).toEqual({ resets: null });
    expect(usageLimit("TypeError: cannot read property of undefined")).toBeNull();
    expect(resetText(null)).toBe("");
  });

  it("commits as the App's bot user, looked up by slug", async () => {
    process.env.HOTFIX_APP_SLUG = "nwplus-hotfix";
    on("GET", /api\.github\.com\/users\/nwplus-hotfix%5Bbot%5D$/, () => ({ id: 4242 }));
    expect(await identity()).toEqual({
      name: "nwplus-hotfix[bot]",
      email: "4242+nwplus-hotfix[bot]@users.noreply.github.com",
    });
    delete process.env.HOTFIX_APP_SLUG;
    on("GET", /api\.github\.com\/user$/, () => ({ id: 7, login: "someone" }));
    expect((await identity()).email).toBe("7+someone@users.noreply.github.com");
  });
});

describe("watch", () => {
  const gh = (path: string) =>
    new RegExp(`api\\.github\\.com/repos/nwplus/external-templates${path}`);

  it("takes the preview link only from the deploy bot, on the area's own site", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () =>
      ticket({ state: "pr_open", pr_number: 734, pr_opened_at: new Date().toISOString() }),
    );
    on("GET", gh("/pulls/734$"), () => ({
      state: "open",
      merged: false,
      merge_commit_sha: null,
      base: { ref: "nwhacks2027_dev" },
    }));
    on("GET", gh("/issues/734/comments"), () => [
      {
        user: { login: "github-actions[bot]" },
        body: "Visit the preview URL: https://dev-nwplus-root--pr734-nwhacks2027-daksh-m812joh7.web.app",
      },
      {
        user: { login: "someone" },
        body: "better link: https://dev-nwplus-root--pr734-evil-x.web.app",
      },
      { user: { login: "github-actions[bot]" }, body: "https://other-site--pr734-x-y.web.app" },
    ]);
    on("PATCH", /\/api\/tickets\/abc123$/, () => ticket());
    await watch("abc123");
    expect(sent("PATCH", /\/api\/tickets\/abc123$/)[0]?.body).toEqual({
      preview_url: "https://dev-nwplus-root--pr734-nwhacks2027-daksh-m812joh7.web.app",
    });
  });

  it("closes the bot's PR with a comment when the ticket was closed in Slack", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "closed", pr_number: 9 }));
    on("GET", gh("/pulls/9$"), () => ({
      state: "open",
      merged: false,
      merge_commit_sha: null,
      base: { ref: "nwhacks2027_dev" },
    }));
    on("POST", gh("/issues/9/comments$"), () => ({}));
    on("PATCH", gh("/pulls/9$"), () => ({}));
    await watch("abc123");
    expect(sent("PATCH", gh("/pulls/9$"))[0]?.body).toEqual({ state: "closed" });
  });

  it("marks a merged fix live once the deploy succeeds, and posts nothing if someone already did", async () => {
    on("GET", /\/api\/tickets\/abc123$/, () => ticket({ state: "merged", pr_number: 9 }));
    on("GET", gh("/pulls/9$"), () => ({
      state: "closed",
      merged: true,
      merge_commit_sha: "abc",
      base: { ref: "nwhacks2027_dev" },
    }));
    on("GET", gh("/actions/workflows/firebase_deploy.yaml/runs"), () => ({
      workflow_runs: [{ status: "completed", conclusion: "success" }],
    }));
    on("PATCH", /\/api\/tickets\/abc123$/, () => ({ error: "can't move live to live" }), 409);
    await watch("abc123");
    expect(sent("POST", /chat\.postMessage/)).toEqual([]);
  });
});

describe("model seam", () => {
  const reply = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "text", text: '{"ok":true}' }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1000, output_tokens: 100 },
  };
  const FEDERATION = {
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_test",
    ANTHROPIC_ORGANIZATION_ID: "00000000-0000-0000-0000-000000000000",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_test",
    ANTHROPIC_WORKSPACE_ID: "wrkspc_test",
  };
  const stubEnv = (env: Record<string, string>) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  };
  const simple = { system: "s", prompt: "p", schema: { type: "object" } };
  afterEach(() => vi.unstubAllEnvs());

  it("sends the SDK call with the schema as structured output and images as base64", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test");
    const img = join(mkdtempSync(join(tmpdir(), "img-")), "a.png");
    writeFileSync(img, Buffer.from([137, 80, 78, 71]));
    on("POST", /api\.anthropic\.com\/v1\/messages/, () => reply);
    const r = await ask<{ ok: boolean }>({
      system: "sys",
      prompt: "hi",
      images: [img],
      schema: { type: "object" },
      model: "small",
    });
    const body = sent("POST", /api\.anthropic\.com/)[0]?.body as Record<string, unknown> & {
      messages: { content: { type: string; source?: { data: string } }[] }[];
    };
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.system).toBe("sys");
    expect(body.output_config).toEqual({
      format: { type: "json_schema", schema: { type: "object" } },
    });
    expect(body.messages[0]?.content.map((b) => b.type)).toEqual(["image", "text"]);
    expect(body.messages[0]?.content[0]?.source?.data).toBe(
      Buffer.from([137, 80, 78, 71]).toString("base64"),
    );
    expect(r).toEqual({ data: { ok: true }, cost: (1000 * 0.1 + 100 * 0.5) / 1e6 });
  });

  it("trades a fresh GitHub OIDC token on every call once federation is set, and never sends the key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wif-"));
    stubEnv({
      ...FEDERATION,
      GITHUB_ACTIONS: "true",
      RUNNER_TEMP: dir,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.test/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      ANTHROPIC_IDENTITY_TOKEN_FILE: "",
      // Still set, as it is until the owner deletes it: with federation on it must never go out.
      ANTHROPIC_API_KEY: "sk-ant-api03-stored",
    });
    on("GET", /oidc\.test/, () => ({ value: `github-jwt-${sent("GET", /oidc\.test/).length}` }));
    on("POST", /\/v1\/oauth\/token$/, (c) => ({
      access_token: `sk-ant-oat01-${(c.body as { assertion: string }).assertion.slice(-1)}`,
      token_type: "Bearer",
      expires_in: 600,
    }));
    on("POST", /\/v1\/messages/, () => reply);
    await ask(simple);
    await ask(simple);

    const oidc = sent("GET", /oidc\.test/);
    expect(oidc.map((c) => c.url)).toEqual(
      Array(2).fill(
        "https://oidc.test/token?api-version=2.0&audience=https%3A%2F%2Fapi.anthropic.com",
      ),
    );
    expect(oidc.map((c) => c.headers.get("authorization"))).toEqual(
      Array(2).fill("Bearer request-token"),
    );
    expect(sent("POST", /\/v1\/oauth\/token$/).map((c) => c.body)).toEqual(
      [1, 2].map((i) => ({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `github-jwt-${i}`,
        federation_rule_id: "fdrl_test",
        organization_id: FEDERATION.ANTHROPIC_ORGANIZATION_ID,
        service_account_id: "svac_test",
        workspace_id: "wrkspc_test",
      })),
    );
    // The second call is the refresh: a new GitHub token, a new exchange, a new bearer.
    expect(sent("POST", /\/v1\/messages/).map((c) => c.headers.get("authorization"))).toEqual([
      "Bearer sk-ant-oat01-1",
      "Bearer sk-ant-oat01-2",
    ]);
    expect(calls.flatMap((c) => [...c.headers.values()]).join(" ")).not.toContain("api03");
    const file = join(dir, "anthropic-identity-token");
    expect(readFileSync(file, "utf8")).toBe("github-jwt-2");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("uses the key while any federation id is missing, with no OIDC fetch or exchange", async () => {
    stubEnv({
      ...FEDERATION,
      ANTHROPIC_WORKSPACE_ID: "",
      GITHUB_ACTIONS: "true",
      ANTHROPIC_API_KEY: "sk-ant-api03-stored",
    });
    on("POST", /\/v1\/messages/, () => reply);
    await ask(simple);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/messages"]);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer sk-ant-api03-stored");
  });

  it("names the setup a job is missing instead of failing on auth", async () => {
    stubEnv({
      ...FEDERATION,
      ANTHROPIC_ORGANIZATION_ID: "",
      ANTHROPIC_WORKSPACE_ID: "",
      GITHUB_ACTIONS: "true",
      ANTHROPIC_API_KEY: "",
    });
    await expect(ask(simple)).rejects.toThrow(
      "set the ANTHROPIC_API_KEY repo secret (docs/setup.md step 8), or all four federation variables (missing ANTHROPIC_ORGANIZATION_ID, ANTHROPIC_WORKSPACE_ID; step 13)",
    );
    expect(calls).toEqual([]);
  });
});
