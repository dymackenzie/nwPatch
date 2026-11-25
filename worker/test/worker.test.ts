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
  oidcKit,
  QA,
  slackRequest,
} from "./helpers.ts";

const store = () => new D1Store(env.DB);

beforeEach(async () => {
  await env.DB.batch(
    ["messages", "qa_threads", "tickets", "settings", "spend", "grants", "runs"].map((t) =>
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

describe("OIDC grants", () => {
  async function setup(state = "running") {
    const s = store();
    const t = await s.createTicket({
      message_id: "m",
      target: "nwhacks-2027",
      kind: "site-bug",
      state: state as "running",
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
    const inputs = {
      mode: "fix",
      files: [
        {
          name: "shot.png",
          source: "slack",
          url: "https://files.slack.com/files-pri/T1-F1/shot.png",
        },
        { name: "evil", source: "slack", url: "https://evil.test/x" },
      ],
    };
    await s.setInputs(t.id, JSON.stringify(inputs));
    await s.setInputs(other.id, JSON.stringify(inputs));
    const kit = await oidcKit();
    const { deps, calls, settle } = makeDeps(s);
    const seen: { url: string; headers: Record<string, string> }[] = [];
    deps.fetcher = async (input, init) => {
      const url = String(input);
      seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      if (url === "https://jwks.test/keys") return Response.json(kit.jwks);
      if (url.startsWith("https://files.slack.com/"))
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "content-type": "image/png" },
        });
      if (url.startsWith("https://api.anthropic.com/v1/messages")) {
        const sse =
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100000,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":50000}}\n\n';
        return new Response(sse, {
          headers: { "content-type": "text/event-stream", "request-id": "req_1" },
        });
      }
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
    const exchange = async (jwt: string, ticket_id = t.id) =>
      app.fetch(
        new Request("https://bot.test/oidc/exchange", {
          method: "POST",
          headers: { authorization: `Bearer ${jwt}` },
          body: JSON.stringify({ ticket_id }),
        }),
      );
    return { s, t, other, kit, app, exchange, seen, calls, settle };
  }

  it("refuses tokens that aren't from ticket.yml on main in this repo", async () => {
    const { kit, exchange } = await setup();
    for (const over of [
      { repository: "someone/fork" },
      { ref: "refs/heads/feature" },
      { workflow_ref: "nwplus/hotfix-bot/.github/workflows/ci.yml@refs/heads/main" },
      { aud: "something-else" },
      { exp: Math.floor(Date.now() / 1000) - 10 },
      { event_name: "pull_request" },
      { runner_environment: "self-hosted" },
    ]) {
      expect((await exchange(await kit.sign(over))).status, JSON.stringify(over)).toBe(401);
    }
    expect((await exchange(await kit.sign({}, "unknown-kid"))).status).toBe(401);
    const forged = `${(await kit.sign()).split(".").slice(0, 2).join(".")}.${btoa("nope")}`;
    expect((await exchange(forged)).status).toBe(401);
  });

  it("gives a run one ticket, and a ticket one run", async () => {
    const { t, other, kit, exchange } = await setup();
    expect((await exchange(await kit.sign({ run_id: "1001" }))).status).toBe(200);
    // The agent mints its own OIDC token in the same run and asks for another ticket.
    expect((await exchange(await kit.sign({ run_id: "1001" }), other.id)).status).toBe(409);
    // Another run can't take a ticket that's already claimed.
    expect((await exchange(await kit.sign({ run_id: "2002" }), t.id)).status).toBe(409);
    // A re-run attempt of the same run can.
    expect((await exchange(await kit.sign({ run_id: "1001" }), t.id)).status).toBe(200);
  });

  it("only grants prepared, running tickets", async () => {
    const { kit, exchange } = await setup("queued");
    expect((await exchange(await kit.sign())).status).toBe(409);
  });

  it("serves inputs and only the listed Slack files, with the bot token added", async () => {
    const { app, kit, exchange, seen } = await setup();
    const { token } = (await (await exchange(await kit.sign())).json()) as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    const inputs = (await (
      await app.fetch(new Request("https://bot.test/grant/inputs", { headers: auth }))
    ).json()) as { inputs: { mode: string } };
    expect(inputs.inputs.mode).toBe("fix");
    const file = await app.fetch(new Request("https://bot.test/grant/files/0", { headers: auth }));
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(
      seen.find((x) => x.url.startsWith("https://files.slack.com/"))?.headers.authorization,
    ).toBe("Bearer xoxb-test");
    expect(
      (await app.fetch(new Request("https://bot.test/grant/files/1", { headers: auth }))).status,
    ).toBe(404);
    expect(
      (
        await app.fetch(
          new Request("https://bot.test/grant/files/0", {
            headers: { authorization: "Bearer nope" },
          }),
        )
      ).status,
    ).toBe(401);
  });

  it("posts screenshots to the ticket's thread only", async () => {
    const { app, kit, exchange, calls } = await setup();
    const { token } = (await (await exchange(await kit.sign())).json()) as { token: string };
    const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const up = await app.fetch(
      new Request("https://bot.test/grant/upload/file?name=after.png", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "image/png",
          "content-length": String(png.length),
        },
        body: png,
      }),
    );
    expect(await up.json()).toEqual({ file_id: "F0ABCDEF1" });
    const done = await app.fetch(
      new Request("https://bot.test/grant/upload/complete", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          files: [{ id: "F0ABCDEF1", title: "After" }],
          comment: "<!channel> Before / After",
        }),
      }),
    );
    expect(done.status).toBe(204);
    expect(calls.find((c) => c.method === "files.completeUploadExternal")?.args).toMatchObject({
      channel_id: HOTFIX,
      thread_ts: "600.000",
      initial_comment: " Before / After",
    });
  });

  it("proxies Anthropic with the real key, meters the cost and stops at the cap", async () => {
    const { s, t, app, kit, exchange, seen, settle } = await setup();
    const { token } = (await (await exchange(await kit.sign())).json()) as { token: string };
    const call = () =>
      app.fetch(
        new Request("https://bot.test/anthropic/v1/messages?beta=true", {
          method: "POST",
          headers: {
            "x-api-key": token,
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({ model: "claude-opus-5-5", stream: true }),
        }),
      );
    const first = await call();
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("message_delta");
    await settle();
    const up = seen.find((x) => x.url.startsWith("https://api.anthropic.com"));
    expect(up?.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(up?.headers["x-api-key"]).toBe("sk-ant-real");
    // 100k in at $4/M plus 50k out at $20/M is $1.40.
    expect((await s.getTicket(t.id))?.cost_usd).toBeCloseTo(1.4);
    await (await call()).text();
    await settle();
    await (await call()).text(); // $4.20 spent, past the $3 cap after this one
    await settle();
    const stopped = await call();
    expect(stopped.status).toBe(403);
    expect(
      (
        await app.fetch(
          new Request("https://bot.test/anthropic/v1/complete", {
            method: "POST",
            headers: { "x-api-key": token },
          }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await app.fetch(
          new Request("https://bot.test/anthropic/v1/messages", {
            method: "POST",
            headers: { "x-api-key": "f".repeat(48) },
          }),
        )
      ).status,
    ).toBe(401);
  });
});
