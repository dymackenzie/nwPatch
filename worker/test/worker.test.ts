import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import worker from "../src/index.ts";
import { verifySlack } from "../src/slack.ts";
import { D1Store } from "../src/store.ts";
import {
  api,
  event,
  GUEST,
  githubRequest,
  HOTFIX,
  interaction,
  LEAD,
  MEMBER,
  makeDeps,
  QA,
  slackRequest,
} from "./helpers.ts";

const store = () => new D1Store(env.DB);

beforeEach(async () => {
  await env.DB.batch(
    ["messages", "qa_threads", "tickets", "settings", "spend"].map((t) =>
      env.DB.prepare(`delete from ${t}`),
    ),
  );
});

describe("slack signature", () => {
  it("accepts a good signature and rejects a bad, stale or missing one", async () => {
    const req = await slackRequest("/slack/events", "hello");
    const ts = req.headers.get("x-slack-request-timestamp") ?? "";
    const sig = req.headers.get("x-slack-signature") ?? "";
    expect(await verifySlack("test-signing", "hello", ts, sig)).toBe(true);
    expect(await verifySlack("test-signing", "hello!", ts, sig)).toBe(false);
    expect(await verifySlack("other", "hello", ts, sig)).toBe(false);
    expect(await verifySlack("test-signing", "hello", ts, sig, Number(ts) + 301)).toBe(false);
    expect(await verifySlack("test-signing", "hello", undefined, sig)).toBe(false);
  });
});

describe("entry file", () => {
  it("answers Slack's url check and refuses unsigned requests", async () => {
    const ctx = createExecutionContext();
    const ok = await worker.fetch(
      await slackRequest(
        "/slack/events",
        JSON.stringify({ type: "url_verification", challenge: "abc" }),
      ),
      env as never,
      ctx,
    );
    expect(await ok.json()).toEqual({ challenge: "abc" });
    const bad = await worker.fetch(
      await slackRequest("/slack/events", "{}", "wrong"),
      env as never,
      ctx,
    );
    expect(bad.status).toBe(401);
  });

  it("guards the ticket API with the bearer secret", async () => {
    const ctx = createExecutionContext();
    expect((await worker.fetch(api("/tickets", {}, "nope"), env as never, ctx)).status).toBe(401);
    expect((await worker.fetch(api("/tickets"), env as never, ctx)).status).toBe(200);
    await waitOnExecutionContext(ctx);
  });
});

describe("intake", () => {
  it("acks before the slow work finishes (the 3 second rule)", async () => {
    const s = store();
    await s.addQaThread({
      channel: QA,
      ts: "100.000",
      target: "nwhacks-2027",
      registered_by: LEAD,
    });
    // users.info takes 5 seconds; the ack must not wait for it.
    const { deps, dispatched, settle } = makeDeps(s, { slowMs: 5000 });
    const app = createApp(deps);
    const started = Date.now();
    const res = await app.fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: QA,
          ts: "101.000",
          thread_ts: "100.000",
          user: MEMBER,
          text: "faq overflows on my phone",
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(dispatched).toHaveLength(0);
    await settle();
    expect(dispatched).toEqual([{ type: "triage", payload: { message_id: `${QA}-101.000` } }]);
  }, 10_000);

  it("stores QA thread replies and top-level hotfix posts, ignoring the rest", async () => {
    const s = store();
    await s.addQaThread({
      channel: QA,
      ts: "100.000",
      target: "nwhacks-2027",
      registered_by: LEAD,
    });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const send = async (e: Record<string, unknown>) =>
      app.fetch(await slackRequest("/slack/events", event(e)));

    await send({
      type: "message",
      channel: QA,
      ts: "101.000",
      thread_ts: "100.000",
      user: MEMBER,
      text: "a",
    });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "102.000",
      user: MEMBER,
      text: "b",
      files: [{ id: "F1", name: "s.png", original_w: 1179, original_h: 2556 }],
    });
    await send({
      type: "message",
      channel: QA,
      ts: "103.000",
      user: MEMBER,
      text: "not in a thread",
    });
    await send({
      type: "message",
      channel: QA,
      ts: "104.000",
      thread_ts: "999.000",
      user: MEMBER,
      text: "other thread",
    });
    await send({ type: "message", channel: HOTFIX, ts: "105.000", user: GUEST, text: "guest" });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "106.000",
      bot_id: "B1",
      user: MEMBER,
      text: "bot",
    });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "107.000",
      user: MEMBER,
      user_team: "T0OTHER",
      text: "connect",
    });
    await send({
      type: "message",
      channel: HOTFIX,
      ts: "102.000",
      subtype: "message_changed",
      user: MEMBER,
    });
    await send({
      type: "message",
      channel: QA,
      ts: "101.000",
      thread_ts: "100.000",
      user: MEMBER,
      text: "a",
    });
    await settle();

    expect(dispatched.map((x) => x.payload.message_id).sort()).toEqual(
      [`${QA}-101.000`, `${HOTFIX}-102.000`].sort(),
    );
    const m = await s.getMessage(`${HOTFIX}-102.000`);
    expect(m?.source).toBe("channel");
    expect(JSON.parse(m?.files ?? "[]")).toEqual([{ id: "F1", name: "s.png", w: 1179, h: 2556 }]);
  });

  it("sends a reply in a ticket thread with an open PR to followup", async () => {
    const s = store();
    const t = await s.createTicket({
      message_id: "m",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "pr_open",
      summary: "x",
      channel: HOTFIX,
      thread_ts: "200.000",
    });
    const { deps, dispatched, settle } = makeDeps(s);
    await createApp(deps).fetch(
      await slackRequest(
        "/slack/events",
        event({
          type: "message",
          channel: HOTFIX,
          ts: "201.000",
          thread_ts: "200.000",
          user: MEMBER,
          text: "still cut off at 375",
        }),
      ),
    );
    await settle();
    expect(dispatched).toEqual([{ type: "followup", payload: { ticket_id: t.id, ts: "201.000" } }]);
  });
});

describe("controls", () => {
  it("lets a lead claim with raising_hand and close with a check, and ignores everyone else", async () => {
    const s = store();
    const a = await s.createTicket({
      message_id: `${QA}-101.000`,
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "queued",
      summary: "a",
      channel: HOTFIX,
      thread_ts: "300.000",
      post_ts: "300.000",
    });
    const b = await s.createTicket({
      message_id: "other",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "pr_open",
      summary: "b",
      channel: HOTFIX,
      thread_ts: "301.000",
      post_ts: "301.000",
    });
    const { deps, settle, calls } = makeDeps(s);
    const app = createApp(deps);
    const react = async (user: string, reaction: string, channel: string, ts: string) =>
      app.fetch(
        await slackRequest(
          "/slack/events",
          event({ type: "reaction_added", user, reaction, item: { type: "message", channel, ts } }),
        ),
      );

    await react(MEMBER, "white_check_mark", QA, "101.000");
    await react(LEAD, "raising_hand", QA, "101.000");
    await react(LEAD, "white_check_mark", HOTFIX, "301.000");
    await react(LEAD, "eyes", HOTFIX, "300.000");
    await settle();

    expect((await s.getTicket(a.id))?.state).toBe("claimed");
    expect((await s.getTicket(a.id))?.claimed_by).toBe(LEAD);
    expect((await s.getTicket(b.id))?.state).toBe("closed");
    expect(calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(2);
  });

  it("registers a QA thread from the shortcut, for leads only", async () => {
    const s = store();
    const { deps, settle } = makeDeps(s);
    const app = createApp(deps);
    const shortcut = (user: string) =>
      interaction({
        type: "message_action",
        callback_id: "track_qa_thread",
        user: { id: user },
        channel: { id: QA },
        message: { ts: "400.000" },
        response_url: "https://hooks.slack.test/r",
      });
    await app.fetch(await slackRequest("/slack/interactions", shortcut(MEMBER)));
    await settle();
    expect(await s.getQaThread(QA, "400.000")).toBeNull();
    await app.fetch(await slackRequest("/slack/interactions", shortcut(LEAD)));
    await settle();
    expect((await s.getQaThread(QA, "400.000"))?.target).toBe("nwhacks-2027");
  });

  it("sends a message anywhere to triage with Send to hotfix bot", async () => {
    const s = store();
    const { deps, dispatched, settle } = makeDeps(s);
    await createApp(deps).fetch(
      await slackRequest(
        "/slack/interactions",
        interaction({
          type: "message_action",
          callback_id: "send_to_hotfix_bot",
          user: { id: MEMBER },
          channel: { id: "C0RANDOM01" },
          message: { ts: "500.000", user: "U0SOMEONE1", text: "navbar overlaps" },
        }),
      ),
    );
    await settle();
    expect(dispatched[0]).toEqual({
      type: "triage",
      payload: { message_id: "C0RANDOM01-500.000" },
    });
    expect((await s.getMessage("C0RANDOM01-500.000"))?.user).toBe("U0SOMEONE1");
  });

  it("queues Fix it anyway for leads and dispatches the fix", async () => {
    const s = store();
    const t = await s.createTicket({
      message_id: "m",
      target: "nwhacks-2027",
      kind: "opinion",
      state: "routed",
      summary: "sticky navbar",
    });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const click = (user: string) =>
      interaction({
        type: "block_actions",
        user: { id: user },
        channel: { id: HOTFIX },
        message: { ts: "1" },
        actions: [{ action_id: "fix_anyway", value: t.id }],
      });
    await app.fetch(await slackRequest("/slack/interactions", click(MEMBER)));
    await settle();
    expect((await s.getTicket(t.id))?.state).toBe("routed");
    await app.fetch(await slackRequest("/slack/interactions", click(LEAD)));
    await settle();
    expect((await s.getTicket(t.id))?.state).toBe("queued");
    expect((await s.getTicket(t.id))?.force).toBe(1);
    expect(dispatched).toEqual([{ type: "fix", payload: { ticket_id: t.id } }]);
  });

  it("answers /hotfix status and pause", async () => {
    const s = store();
    await s.createTicket({
      message_id: "m",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "pr_open",
      summary: "faq overflow",
      section: "faq",
    });
    const { deps } = makeDeps(s);
    const app = createApp(deps);
    const cmd = async (text: string, user = LEAD) =>
      (await (
        await app.fetch(
          await slackRequest(
            "/slack/commands",
            new URLSearchParams({
              command: "/hotfix",
              text,
              user_id: user,
              channel_id: HOTFIX,
            }).toString(),
          ),
        )
      ).json()) as { text: string };
    expect((await cmd("status")).text).toContain("1 pr_open");
    expect((await cmd("pause", MEMBER)).text).toContain("Only leads");
    expect((await cmd("pause")).text).toContain("Paused");
    expect(await s.getSetting("paused:nwhacks-2027")).toBe("1");
    expect((await cmd("frames")).text).toContain("no frame pack yet");
  });
});

describe("ticket API", () => {
  it("creates, reads and moves tickets, and refuses bad transitions", async () => {
    const s = store();
    const app = createApp(makeDeps(s).deps);
    const created = await app.fetch(
      api("/tickets", {
        method: "POST",
        body: JSON.stringify({
          message_id: "m",
          target: "nwhacks-2027",
          kind: "site-bug",
          state: "triaged",
          summary: "x",
          section: "faq",
          nonsense: 1,
        }),
      }),
    );
    expect(created.status).toBe(201);
    const t = (await created.json()) as { id: string; section: string };
    expect(t.section).toBe("faq");

    const skip = await app.fetch(
      api(`/tickets/${t.id}`, { method: "PATCH", body: JSON.stringify({ state: "merged" }) }),
    );
    expect(skip.status).toBe(409);
    const ok = await app.fetch(
      api(`/tickets/${t.id}`, {
        method: "PATCH",
        body: JSON.stringify({ state: "queued", add_cost_usd: 0.42 }),
      }),
    );
    expect(((await ok.json()) as { state: string; cost_usd: number }).cost_usd).toBeCloseTo(0.42);

    const state = (await (await app.fetch(api("/state/nwhacks-2027"))).json()) as {
      spent_today: number;
      paused: boolean;
    };
    expect(state.spent_today).toBeCloseTo(0.42);
    expect(state.paused).toBe(false);
  });
});

describe("github webhooks", () => {
  it("dispatches watch for hotfix PRs only, and only when signed", async () => {
    const s = store();
    const t = await s.createTicket({
      message_id: "m",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "pr_open",
      summary: "x",
      pr_number: 42,
    });
    const { deps, dispatched, settle } = makeDeps(s);
    const app = createApp(deps);
    const repository = { full_name: "nwplus/external-templates" };
    await app.fetch(
      await githubRequest("pull_request", {
        action: "closed",
        repository,
        pull_request: { number: 42, head: { ref: "hotfix/faq-x" } },
      }),
    );
    await app.fetch(
      await githubRequest("pull_request", {
        action: "closed",
        repository,
        pull_request: { number: 42, head: { ref: "feature/x" } },
      }),
    );
    await app.fetch(
      await githubRequest("issue_comment", {
        action: "created",
        repository: { full_name: "someone/else" },
        issue: { number: 42, pull_request: {} },
      }),
    );
    const unsigned = await app.fetch(
      new Request("https://bot.test/github/webhooks", { method: "POST", body: "{}" }),
    );
    await settle();
    expect(unsigned.status).toBe(401);
    expect(dispatched).toEqual([{ type: "watch", payload: { ticket_id: t.id } }]);
  });
});

describe("screenshot relay", () => {
  it("uploads to one ticket's thread with a scoped token, and nothing else", async () => {
    const s = store();
    const t = await s.createTicket({
      message_id: "m",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "running",
      summary: "x",
      channel: HOTFIX,
      thread_ts: "600.000",
    });
    const other = await s.createTicket({
      message_id: "n",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: "running",
      summary: "y",
      channel: HOTFIX,
      thread_ts: "601.000",
    });
    const { deps, calls } = makeDeps(s);
    const uploads: string[] = [];
    deps.fetcher = async (url) => {
      uploads.push(String(url));
      return new Response("ok");
    };
    deps.slack = {
      async call(method, args) {
        calls.push({ method, args });
        return (
          method === "files.getUploadURLExternal"
            ? { upload_url: "https://files.slack.test/u", file_id: "F0ABCDEF1" }
            : {}
        ) as never;
      },
    };
    const app = createApp(deps);
    const { token } = (await (
      await app.fetch(api(`/tickets/${t.id}/upload-token`, { method: "POST" }))
    ).json()) as { token: string };
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const file = (id: string, auth: string) =>
      app.fetch(
        new Request(`https://bot.test/upload/${id}/file?name=after-393x852.png`, {
          method: "POST",
          headers: {
            authorization: auth,
            "content-type": "image/png",
            "content-length": String(png.length),
          },
          body: png,
        }),
      );

    expect((await file(t.id, "Upload nope")).status).toBe(401);
    expect((await file(other.id, `Upload ${token}`)).status).toBe(401);
    const ok = await file(t.id, `Upload ${token}`);
    expect(await ok.json()).toEqual({ file_id: "F0ABCDEF1" });
    expect(uploads).toEqual(["https://files.slack.test/u"]);

    const done = await app.fetch(
      new Request(`https://bot.test/upload/${t.id}/complete`, {
        method: "POST",
        headers: { authorization: `Upload ${token}` },
        body: JSON.stringify({
          files: [{ id: "F0ABCDEF1", title: "After" }],
          comment: "<!channel> Before / After",
        }),
      }),
    );
    expect(done.status).toBe(204);
    const complete = calls.find((c) => c.method === "files.completeUploadExternal");
    expect(complete?.args).toMatchObject({
      channel_id: HOTFIX,
      thread_ts: "600.000",
      initial_comment: " Before / After",
    });
  });
});
