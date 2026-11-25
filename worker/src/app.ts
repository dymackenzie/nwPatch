import type { Target } from "@nwplus/hotfix-targets";
import { isLead, targetForChannel } from "@nwplus/hotfix-targets/helpers";
import { Hono } from "hono";
import type { Dispatch } from "./github.ts";
import { isMember, type Slack, safeEqual, verifyGithub, verifySlack } from "./slack.ts";
import { type Store, TICKET_FIELDS, type Ticket, type TicketPatch } from "./store.ts";
import { canMove, isState, OPEN_STATES } from "./tickets.ts";

export type Deps = {
  store: Store;
  slack: Slack;
  dispatch: Dispatch;
  targets: Target[];
  secrets: { slackSigning: string; api: string; githubWebhook: string };
  defer: (p: Promise<unknown>) => void;
  fetcher?: typeof fetch;
};

type SlackFile = {
  id: string;
  name?: string;
  mimetype?: string;
  original_w?: number;
  original_h?: number;
};
type SlackMessage = {
  ts: string;
  thread_ts?: string;
  user?: string;
  text?: string;
  files?: SlackFile[];
};

const filesJson = (files: SlackFile[] = []) =>
  JSON.stringify(
    files.map((f) => ({
      id: f.id,
      name: f.name,
      mimetype: f.mimetype,
      w: f.original_w,
      h: f.original_h,
    })),
  );

// The channel's own target, or the only live one when a QA thread sits in a general channel.
function pickTarget(d: Deps, channel: string) {
  const own = targetForChannel(d.targets, channel);
  if (own) return own;
  const active = d.targets.filter((t) => t.phase !== "frozen");
  return active.length === 1 ? active[0] : undefined;
}

async function intake(
  d: Deps,
  channel: string,
  m: SlackMessage,
  target: string,
  source: "qa_thread" | "channel" | "shortcut",
  user: string,
) {
  const id = `${channel}-${m.ts}`;
  const fresh = await d.store.insertMessage({
    id,
    channel,
    ts: m.ts,
    thread_ts: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null,
    user,
    text: m.text ?? "",
    files: filesJson(m.files),
    target,
    source,
  });
  if (fresh) await d.dispatch("triage", { message_id: id });
  return fresh;
}

type MessageEvent = SlackMessage & {
  type: "message";
  channel: string;
  subtype?: string;
  bot_id?: string;
  user_team?: string;
};

async function onMessage(d: Deps, e: MessageEvent, team?: string) {
  if (e.bot_id || !e.user) return;
  if (e.subtype && e.subtype !== "file_share" && e.subtype !== "thread_broadcast") return;
  if (e.user_team && team && e.user_team !== team) return;

  const thread = e.thread_ts && e.thread_ts !== e.ts ? e.thread_ts : null;
  if (thread) {
    const qa = await d.store.getQaThread(e.channel, thread);
    if (qa) {
      if (await isMember(d.slack, e.user))
        await intake(d, e.channel, e, qa.target, "qa_thread", e.user);
      return;
    }
    const tickets = await d.store.ticketsInThread(e.channel, thread);
    if (!tickets.length || !(await isMember(d.slack, e.user))) return;
    const open = tickets.find((t) => t.state === "pr_open");
    if (open) return d.dispatch("followup", { ticket_id: open.id, ts: e.ts });
    // An answer to the bot's question goes back through triage with the thread as context.
    const waiting = tickets.find((t) => t.state === "needs_info");
    if (waiting) await intake(d, e.channel, e, waiting.target, "channel", e.user);
    return;
  }

  const target = targetForChannel(d.targets, e.channel);
  if (target && (await isMember(d.slack, e.user))) {
    await intake(d, e.channel, e, target.id, "channel", e.user);
  }
}

type ReactionEvent = {
  type: "reaction_added";
  user: string;
  reaction: string;
  item: { type: string; channel: string; ts: string };
};

const note = (d: Deps, t: Ticket, text: string) =>
  t.channel && t.thread_ts
    ? d.slack.call("chat.postMessage", { channel: t.channel, thread_ts: t.thread_ts, text })
    : Promise.resolve();

async function onReaction(d: Deps, e: ReactionEvent) {
  if (e.item.type !== "message") return;
  const to =
    e.reaction === "raising_hand" ? "claimed" : e.reaction === "white_check_mark" ? "closed" : null;
  if (!to) return;
  for (const t of await d.store.ticketsForItem(e.item.channel, e.item.ts)) {
    const target = d.targets.find((x) => x.id === t.target);
    if (!target || !isLead(target, e.user) || t.state === to || !canMove(t.state, to)) continue;
    await d.store.updateTicket(t.id, {
      state: to,
      claimed_by: to === "claimed" ? e.user : t.claimed_by,
    });
    await note(
      d,
      t,
      to === "claimed"
        ? `<@${e.user}> has this one, so the bot won't start a job.`
        : `Closed by <@${e.user}>.`,
    );
  }
}

type Interaction = {
  type: string;
  callback_id?: string;
  user: { id: string };
  channel: { id: string };
  message: SlackMessage;
  response_url?: string;
  actions?: { action_id: string; value: string }[];
};

const HABITS =
  "Reply in this thread with anything you spot. It helps to name the section, say phone, laptop or half screen, and attach a screenshot.";

async function onShortcut(d: Deps, p: Interaction, reply: (text: string) => Promise<unknown>) {
  const channel = p.channel.id;
  const user = p.user.id;
  if (p.callback_id === "track_qa_thread") {
    const target = pickTarget(d, channel);
    if (!target)
      return reply(
        "This channel isn't linked to a target, so I don't know which site this thread is for.",
      );
    if (!isLead(target, user)) return reply("Only leads can track a QA thread.");
    const ts = p.message.thread_ts ?? p.message.ts;
    await d.store.addQaThread({ channel, ts, target: target.id, registered_by: user });
    await d.slack.call("chat.postMessage", {
      channel,
      thread_ts: ts,
      text: `The hotfix bot is watching this thread for ${target.name}. ${HABITS}`,
    });
    return reply(`Tracking this thread for ${target.name}.`);
  }
  if (p.callback_id === "send_to_hotfix_bot") {
    const parent = p.message.thread_ts;
    const qa = parent ? await d.store.getQaThread(channel, parent) : null;
    const target = qa ? d.targets.find((t) => t.id === qa.target) : pickTarget(d, channel);
    if (!target)
      return reply(
        "I couldn't tell which site this is about. Post it in the hotfix channel instead.",
      );
    if (!(await isMember(d.slack, user))) return;
    const fresh = await intake(
      d,
      channel,
      p.message,
      target.id,
      "shortcut",
      p.message.user ?? user,
    );
    return reply(fresh ? "Sent to the hotfix bot." : "The bot already has this message.");
  }
}

async function onButton(d: Deps, p: Interaction, reply: (text: string) => Promise<unknown>) {
  const action = p.actions?.[0];
  if (!action) return;
  const t = await d.store.getTicket(action.value);
  const target = t && d.targets.find((x) => x.id === t.target);
  if (!t || !target) return reply("That ticket is gone.");
  const user = p.user.id;
  if (!isLead(target, user)) return reply("Only leads can do that.");

  if (action.action_id === "fix_anyway" || action.action_id === "retry") {
    if (!canMove(t.state, "queued"))
      return reply(`This ticket is ${t.state}, so there's nothing to start.`);
    await d.store.updateTicket(t.id, {
      state: "queued",
      force: action.action_id === "fix_anyway" ? 1 : t.force,
    });
    await d.dispatch("fix", { ticket_id: t.id });
    return note(d, t, `<@${user}> started a fix. A job is on its way.`);
  }
  if (action.action_id === "not_a_bug" && canMove(t.state, "closed")) {
    await d.store.updateTicket(t.id, { state: "closed" });
    return note(d, t, `Closed as not a bug by <@${user}>.`);
  }
}

async function status(d: Deps, targets: Target[]) {
  const lines: string[] = [];
  for (const t of targets) {
    const open = await d.store.listTickets({ target: t.id, open: true });
    const spent = await d.store.spentToday(t.id);
    const paused = (await d.store.getSetting(`paused:${t.id}`)) === "1";
    const counts = OPEN_STATES.map((s) => [s, open.filter((x) => x.state === s).length] as const)
      .filter(([, n]) => n)
      .map(([s, n]) => `${n} ${s}`)
      .join(", ");
    lines.push(
      `*${t.name}* (${t.phase}${paused ? ", paused" : ""}): ${counts || "no open tickets"}. Spent today: $${spent.toFixed(2)} of $${t.budgets.per_day_usd}.`,
    );
    for (const x of open.slice(-10)) {
      lines.push(
        `• \`${x.id}\` ${x.state} · ${x.section ?? "?"} · ${x.summary}${x.pr_url ? ` <${x.pr_url}|PR>` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

async function frames(d: Deps, targets: Target[]) {
  const lines: string[] = [];
  for (const t of targets) {
    const raw = await d.store.getSetting(`frames:${t.id}`);
    if (!raw) {
      lines.push(
        `*${t.name}*: no frame pack yet. Run \`/hotfix frames refresh\` or post 1x PNGs in the frames thread.`,
      );
      continue;
    }
    const pack = JSON.parse(raw) as {
      refreshed_at: string;
      labels: Record<string, { name: string; width: number; height: number }>;
    };
    const labels = Object.entries(pack.labels)
      .map(([label, f]) => `• \`${label}\` ${f.name} (${f.width} x ${f.height})`)
      .join("\n");
    lines.push(
      `*${t.name}*: last refreshed ${pack.refreshed_at.slice(0, 16).replace("T", " ")} UTC\n${labels}`,
    );
  }
  return lines.join("\n");
}

async function command(d: Deps, text: string, user: string, channel: string) {
  const own = pickTarget(d, channel);
  const targets = own ? [own] : d.targets;
  const words = text.trim().toLowerCase().split(/\s+/);
  if (words[0] === "status") return status(d, targets);
  if (words[0] === "frames" && words[1] === "refresh") {
    if (!own) return "Run this in a target's hotfix channel.";
    d.defer(d.dispatch("frames", { target: own.id, force: true }));
    return "Refreshing the frame pack. The bot posts in the frames thread when it's done.";
  }
  if (words[0] === "frames") return frames(d, targets);
  if (words[0] === "pause" || words[0] === "resume") {
    if (!own) return "Run this in a target's hotfix channel.";
    if (!isLead(own, user)) return "Only leads can pause the bot.";
    await d.store.setSetting(`paused:${own.id}`, words[0] === "pause" ? "1" : "0");
    return words[0] === "pause"
      ? `Paused ${own.name}. Triage still runs; no fix jobs start until \`/hotfix resume\`.`
      : `Resumed ${own.name}.`;
  }
  return "Try `/hotfix status`, `/hotfix frames`, `/hotfix frames refresh`, `/hotfix pause` or `/hotfix resume`.";
}

async function githubHook(d: Deps, event: string, p: Record<string, unknown>) {
  const repo = (p.repository as { full_name?: string } | undefined)?.full_name;
  const targets = d.targets.filter((t) => t.repo === repo);
  if (!targets.length) return;

  if (event === "workflow_run") {
    const run = p.workflow_run as { conclusion: string; head_branch: string };
    if (p.action !== "completed" || run.conclusion !== "success") return;
    for (const t of targets) {
      if (run.head_branch !== t.branches.staging && run.head_branch !== t.branches.prod) continue;
      for (const x of await d.store.listTickets({ target: t.id, open: true })) {
        if (x.state === "merged") await d.dispatch("watch", { ticket_id: x.id });
      }
    }
    return;
  }

  let number: number | undefined;
  if (event === "pull_request") {
    const pr = p.pull_request as { number: number; head: { ref: string } };
    if (!pr.head.ref.startsWith("hotfix/")) return;
    number = pr.number;
  } else if (event === "issue_comment") {
    const issue = p.issue as { number: number; pull_request?: unknown };
    if (!issue.pull_request) return;
    number = issue.number;
  }
  if (!number) return;
  for (const t of targets) {
    const ticket = await d.store.ticketByPr(t.id, number);
    if (ticket) await d.dispatch("watch", { ticket_id: ticket.id });
  }
}

export function createApp(d: Deps) {
  const app = new Hono();
  const fetcher = d.fetcher ?? fetch;
  const respond = (url: string | undefined) => (text: string) =>
    url
      ? fetcher(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ response_type: "ephemeral", text }),
        })
      : Promise.resolve();

  // Slack wants an answer within 3 seconds, so anything slower runs after the response.
  const slackBody = async (c: {
    req: { text(): Promise<string>; header(n: string): string | undefined };
  }) => {
    const body = await c.req.text();
    const ok = await verifySlack(
      d.secrets.slackSigning,
      body,
      c.req.header("x-slack-request-timestamp"),
      c.req.header("x-slack-signature"),
    );
    return ok ? body : null;
  };

  app.get("/", (c) => c.text("hotfix bot"));

  app.post("/slack/events", async (c) => {
    const body = await slackBody(c);
    if (body === null) return c.text("bad signature", 401);
    const p = JSON.parse(body) as {
      type: string;
      challenge?: string;
      team_id?: string;
      event?: { type: string };
    };
    if (p.type === "url_verification") return c.json({ challenge: p.challenge });
    // We ack fast, so a retry means a duplicate; the first delivery already ran.
    if (c.req.header("x-slack-retry-num")) return c.body(null, 200);
    const e = p.event;
    if (e?.type === "message") d.defer(onMessage(d, e as MessageEvent, p.team_id));
    if (e?.type === "reaction_added") d.defer(onReaction(d, e as ReactionEvent));
    return c.body(null, 200);
  });

  app.post("/slack/interactions", async (c) => {
    const body = await slackBody(c);
    if (body === null) return c.text("bad signature", 401);
    const p = JSON.parse(new URLSearchParams(body).get("payload") ?? "{}") as Interaction;
    const reply = respond(p.response_url);
    if (p.type === "message_action") d.defer(onShortcut(d, p, reply));
    if (p.type === "block_actions") d.defer(onButton(d, p, reply));
    return c.body(null, 200);
  });

  app.post("/slack/commands", async (c) => {
    const body = await slackBody(c);
    if (body === null) return c.text("bad signature", 401);
    const f = new URLSearchParams(body);
    const text = await command(
      d,
      f.get("text") ?? "",
      f.get("user_id") ?? "",
      f.get("channel_id") ?? "",
    );
    return c.json({ response_type: "ephemeral", text });
  });

  app.post("/github/webhooks", async (c) => {
    const body = await c.req.text();
    if (!(await verifyGithub(d.secrets.githubWebhook, body, c.req.header("x-hub-signature-256")))) {
      return c.text("bad signature", 401);
    }
    d.defer(githubHook(d, c.req.header("x-github-event") ?? "", JSON.parse(body)));
    return c.body(null, 202);
  });

  const api = new Hono();
  api.use(async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    if (!d.secrets.api || !safeEqual(auth, `Bearer ${d.secrets.api}`))
      return c.text("unauthorized", 401);
    await next();
  });

  api.get("/messages/:id", async (c) => {
    const m = await d.store.getMessage(c.req.param("id"));
    return m ? c.json(m) : c.notFound();
  });
  api.post("/messages/:id/triaged", async (c) => {
    await d.store.markTriaged(c.req.param("id"));
    return c.body(null, 204);
  });

  api.get("/tickets", async (c) => {
    const q = c.req.query();
    return c.json(
      await d.store.listTickets({
        target: q.target,
        message_id: q.message_id,
        open: q.open === "1",
      }),
    );
  });
  api.post("/tickets", async (c) => {
    const b = await c.req.json<Record<string, unknown>>();
    if (
      typeof b.message_id !== "string" ||
      typeof b.target !== "string" ||
      typeof b.kind !== "string"
    ) {
      return c.text("message_id, target and kind are required", 400);
    }
    if (!isState(b.state) || typeof b.summary !== "string")
      return c.text("bad state or summary", 400);
    const fields = pick(b);
    return c.json(
      await d.store.createTicket({
        ...fields,
        message_id: b.message_id,
        target: b.target,
        kind: b.kind,
        state: b.state,
        summary: b.summary,
      }),
      201,
    );
  });
  api.get("/tickets/:id", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    return t ? c.json(t) : c.notFound();
  });
  api.patch("/tickets/:id", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    if (!t) return c.notFound();
    const b = await c.req.json<Record<string, unknown>>();
    if (b.state !== undefined && (!isState(b.state) || !canMove(t.state, b.state))) {
      return c.json({ error: `can't move ${t.state} to ${String(b.state)}`, ticket: t }, 409);
    }
    if (typeof b.add_cost_usd === "number" && b.add_cost_usd > 0) {
      await d.store.addCost(t.id, t.target, b.add_cost_usd);
    }
    return c.json(await d.store.updateTicket(t.id, pick(b)));
  });

  api.get("/state/:target", async (c) => {
    const id = c.req.param("target");
    const t = d.targets.find((x) => x.id === id);
    if (!t) return c.notFound();
    return c.json({
      paused: (await d.store.getSetting(`paused:${id}`)) === "1",
      spent_today: await d.store.spentToday(id),
      per_day_usd: t.budgets.per_day_usd,
    });
  });
  api.get("/settings/:key", async (c) => {
    const v = await d.store.getSetting(c.req.param("key"));
    return v === null ? c.notFound() : c.json(JSON.parse(v));
  });
  api.put("/settings/:key", async (c) => {
    if (c.req.param("key") === "gh_token") return c.text("reserved", 403);
    await d.store.setSetting(c.req.param("key"), JSON.stringify(await c.req.json()));
    return c.body(null, 204);
  });

  // The fix job's agent VM never holds the Slack token, so its screenshots come through here
  // with a token that only posts files to one ticket's thread, a dozen times, for two hours.
  api.post("/tickets/:id/upload-token", async (c) => {
    const t = await d.store.getTicket(c.req.param("id"));
    if (!t) return c.notFound();
    const token = hex(crypto.getRandomValues(new Uint8Array(24)));
    const grant: Grant = {
      hash: await sha256(token),
      expires: Date.now() + 2 * 3_600_000,
      left: 12,
    };
    await d.store.setSetting(`upload:${t.id}`, JSON.stringify(grant));
    return c.json({ token });
  });

  const granted = async (id: string, auth: string | undefined, spend: boolean) => {
    const raw = await d.store.getSetting(`upload:${id}`);
    const token = auth?.match(/^Upload ([0-9a-f]{48})$/)?.[1];
    if (!raw || !token) return null;
    const g = JSON.parse(raw) as Grant;
    if (g.expires < Date.now() || g.left <= 0 || !safeEqual(g.hash, await sha256(token)))
      return null;
    if (spend) await d.store.setSetting(`upload:${id}`, JSON.stringify({ ...g, left: g.left - 1 }));
    const t = await d.store.getTicket(id);
    return t?.channel && t.thread_ts ? t : null;
  };

  app.post("/upload/:id/file", async (c) => {
    const t = await granted(c.req.param("id"), c.req.header("authorization"), true);
    if (!t) return c.text("unauthorized", 401);
    const length = Number(c.req.header("content-length"));
    const name = (c.req.query("name") ?? "shot.png").replace(/[^\w.-]/g, "_").slice(0, 60);
    if (!length || length > 8_000_000 || c.req.header("content-type") !== "image/png")
      return c.text("one PNG up to 8 MB", 400);
    const { upload_url, file_id } = await d.slack.call<{ upload_url: string; file_id: string }>(
      "files.getUploadURLExternal",
      {
        filename: name,
        length: String(length),
      },
    );
    // Streamed straight through, so the Worker spends no CPU on the bytes.
    const res = await fetcher(upload_url, {
      method: "POST",
      body: c.req.raw.body,
      headers: { "content-length": String(length) },
    });
    return res.ok ? c.json({ file_id }) : c.text("upload failed", 502);
  });

  app.post("/upload/:id/complete", async (c) => {
    const t = await granted(c.req.param("id"), c.req.header("authorization"), false);
    if (!t) return c.text("unauthorized", 401);
    const b = await c.req.json<{ files?: { id: string; title: string }[]; comment?: string }>();
    const files = (b.files ?? []).filter((f) => /^F[A-Z0-9]{6,}$/.test(f.id)).slice(0, 6);
    if (!files.length) return c.text("no files", 400);
    await d.slack.call("files.completeUploadExternal", {
      files: files.map((f) => ({ id: f.id, title: plain(f.title).slice(0, 80) })),
      channel_id: t.channel,
      thread_ts: t.thread_ts,
      initial_comment: plain(b.comment ?? "").slice(0, 300),
    });
    return c.body(null, 204);
  });

  app.route("/api", api);
  return app;
}

type Grant = { hash: string; expires: number; left: number };
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
// Text from the agent's VM never pings anyone.
export const plain = (s: string) =>
  s.replace(/<[!@#][^>]*>/g, "").replace(/@(channel|here|everyone)\b/g, "$1");

function pick(b: Record<string, unknown>): TicketPatch {
  const out: Record<string, unknown> = {};
  for (const k of TICKET_FIELDS) {
    const v = b[k];
    if (v === undefined) continue;
    if (v !== null && typeof v !== "string" && typeof v !== "number") continue;
    out[k] = v;
  }
  return out as TicketPatch;
}
