import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { api, output, post, react, readJson, slack, type Ticket } from "./lib.ts";
import type { Loaded } from "./load.ts";
import type { Item, OpenTicket } from "./triage.ts";

type Triaged = {
  items: (Item & { needs_art?: boolean; design_reason?: string })[];
  actions: { action: "close" | "claim"; ticket: string | null; note: string }[];
  status_question: boolean;
  cost: number;
};
type State = { paused: boolean; spent_today: number; per_day_usd: number };

const LABEL: Record<string, string> = {
  "site-bug": "Site bug",
  design: "Design",
  content: "Content",
  opinion: "Opinion",
  needs_info: "Needs info",
};

// Where a new ticket starts. Only an auto, unpaused, in-budget site bug starts a job by itself.
export function startState(kind: string, area: Area, s: State) {
  if (kind === "needs_info") return { state: "needs_info", note: null };
  if (kind !== "site-bug") return { state: "routed", note: null };
  if (area.risk === "never")
    return { state: "routed", note: "This area is set to never, so no job will start." };
  if (area.risk === "ask")
    return { state: "routed", note: "This area waits for a lead before starting a job." };
  if (s.paused)
    return {
      state: "triaged",
      note: "The bot is paused, so no job will start until `/hotfix resume`.",
    };
  if (s.spent_today >= s.per_day_usd)
    return { state: "routed", note: "Today's budget is used up, so this waits for Fix it anyway." };
  return { state: "queued", note: null };
}

export function ticketBlocks(
  t: Pick<Ticket, "id" | "kind" | "section" | "device" | "viewport" | "summary" | "state">,
  extra: string[],
  link: string | null,
) {
  const where = [t.section, t.device && t.device !== "unknown" ? t.device : null, t.viewport]
    .filter(Boolean)
    .join(" · ");
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${LABEL[t.kind] ?? t.kind}* · ${where} · \`${t.id}\`\n> ${t.summary}`,
      },
    },
  ];
  const context = [...extra, link ? `<${link}|Source message>` : null].filter(Boolean);
  if (context.length)
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: context.join(" · ") }] });
  if (t.state === "routed" || t.state === "triaged") {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Fix it anyway" },
          action_id: "fix_anyway",
          value: t.id,
        },
        {
          type: "button",
          text: { type: "plain_text", text: "Not a bug" },
          action_id: "not_a_bug",
          value: t.id,
        },
      ],
    });
  }
  return blocks;
}

function statusText(open: OpenTicket[]) {
  const n = (s: string[]) => open.filter((t) => s.includes(t.state)).length;
  const prs = n(["pr_open"]);
  const merged = n(["merged"]);
  const waiting = n(["queued", "running", "triaged"]);
  const leads = n(["routed", "needs_info", "claimed"]);
  return `Right now: ${prs} with a draft PR open, ${merged} merged and waiting on the deploy, ${waiting} being worked on, ${leads} with a person. Fixes go up once their PR is reviewed and merged.`;
}

// The Slack files behind an item's image indexes (stills from recordings stay in triage).
export function imageRefs(r: Pick<Loaded, "files">, indexes: number[]) {
  const seen = r.files.filter((f) => f.path);
  return indexes.flatMap((i) => {
    const f = seen[i];
    return f?.url && !f.name?.endsWith("(still)") ? [{ name: f.name ?? "image", url: f.url }] : [];
  });
}

export async function report(dir: string) {
  const r = readJson<Loaded>(join(dir, "report.json"));
  const t = readJson<Triaged>(join(dir, "items.json"));
  const open = readJson<OpenTicket[]>(join(dir, "open.json"));
  const target: Target = getTarget(r.target);
  const thread = r.thread_ts ?? r.ts;
  const queued: string[] = [];

  if (target.phase === "frozen") {
    if (t.items.length)
      await post(
        r.channel,
        thread,
        `${target.name} is archived for the season, so the bot isn't taking fixes for it.`,
      );
    return queued;
  }

  for (const a of t.actions) {
    const ticket = a.ticket ? await api<Ticket>(`/tickets/${a.ticket}`) : null;
    if (!ticket) continue;
    const to = a.action === "close" ? "closed" : "claimed";
    await api(`/tickets/${ticket.id}`, {
      method: "PATCH",
      body: { state: to, claimed_by: to === "claimed" ? r.user : undefined },
    }).catch(() => null);
    if (ticket.channel && ticket.thread_ts) {
      await post(
        ticket.channel,
        ticket.thread_ts,
        to === "closed"
          ? `Closed after <@${r.user}>'s reply in the QA thread.`
          : `<@${r.user}> has this one, so the bot won't start a job.`,
      );
    }
  }

  if (t.status_question) await post(r.channel, thread, statusText(open));

  const state = await api<State>(`/state/${target.id}`);
  const hotfix = target.slack.channels[0] as string;
  const topLevelHere = !r.thread_ts && target.slack.channels.includes(r.channel);
  const reportable = t.items.filter((it) => it.kind !== "duplicate" && it.kind !== "not_site");
  const link = (
    await slack<{ permalink: string }>("chat.getPermalink", {
      channel: r.channel,
      message_ts: r.ts,
    })
  ).permalink;
  let created = 0;

  for (const it of t.items) {
    if (it.kind === "not_site") continue;
    const dupe = it.duplicate_of ? await api<Ticket>(`/tickets/${it.duplicate_of}`) : null;
    const images = imageRefs(r, it.images);
    if (it.kind === "duplicate" && dupe) {
      // Same problem again: its screenshots join the first ticket instead of opening another.
      if (images.length) {
        const also = [
          ...JSON.parse(dupe.also || "[]"),
          { message_id: r.message_id, files: images },
        ];
        await api(`/tickets/${dupe.id}`, { method: "PATCH", body: { also: JSON.stringify(also) } });
      }
      if (dupe.channel && dupe.thread_ts) {
        const shots = images.length
          ? ` with ${images.length === 1 ? "a screenshot" : `${images.length} screenshots`}`
          : "";
        await post(dupe.channel, dupe.thread_ts, `Reported again${shots}: <${link}|message>.`);
      }
      continue;
    }
    const area = target.areas.find((a) => a.id === it.area) ?? (target.areas[0] as Area);
    const start = startState(it.kind, area, state);
    const fields = {
      area: area.id,
      kind: it.kind === "needs_info" ? "site-bug" : it.kind,
      section: it.sections.join(", "),
      device: it.device,
      browser: it.browser,
      viewport: it.viewport,
      summary: it.summary,
      item: JSON.stringify({ ...it, image_files: images }),
      needs_art: it.needs_art ? 1 : 0,
    };

    // An answer to a needs_info question updates that ticket instead of opening another.
    let ticket: Ticket;
    if (dupe && dupe.state === "needs_info") {
      ticket = await api<Ticket>(`/tickets/${dupe.id}`, {
        method: "PATCH",
        body: { ...fields, state: start.state },
      });
    } else {
      ticket = await api<Ticket>("/tickets", {
        method: "POST",
        body: { ...fields, message_id: r.message_id, target: target.id, state: start.state },
      });
      created++;
    }
    if (start.state === "queued") queued.push(ticket.id);

    const extra = [
      it.design_reason ? `Design check: ${it.design_reason}` : null,
      it.needs_art ? "Needs art from the designers" : null,
      it.kind === "content" && area.content
        ? `<@${area.content.owner}> this lives in the CMS (${area.content.cms})`
        : null,
      start.note,
    ].filter((x): x is string => !!x);

    if (it.kind === "needs_info") {
      // Ask where the reporter is; the answer comes back through triage with this as context.
      const q = await post(
        r.channel,
        thread,
        it.question ?? "Which section is this, and on what screen?",
      );
      await api(`/tickets/${ticket.id}`, {
        method: "PATCH",
        body: { channel: r.channel, thread_ts: thread, post_ts: q.ts },
      });
      continue;
    }
    if (dupe && dupe.state === "needs_info" && dupe.channel && dupe.thread_ts) {
      await post(
        dupe.channel,
        dupe.thread_ts,
        "Thanks, that's enough to go on.",
        ticketBlocks(ticket, extra, link),
      );
      continue;
    }
    // A single report posted in the hotfix channel keeps its own thread; anything else gets a post.
    const single = topLevelHere && reportable.length === 1;
    const posted = single
      ? await post(r.channel, r.ts, ticket.summary, ticketBlocks(ticket, extra, null))
      : await post(hotfix, null, ticket.summary, ticketBlocks(ticket, extra, link));
    await api(`/tickets/${ticket.id}`, {
      method: "PATCH",
      body: single
        ? { channel: r.channel, thread_ts: r.ts, post_ts: posted.ts }
        : { channel: hotfix, thread_ts: posted.ts, post_ts: posted.ts },
    });
  }

  if (created) await react(r.channel, r.ts, "robot_face");
  await api(`/messages/${encodeURIComponent(r.message_id)}/triaged`, { method: "POST" });
  return queued;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: report.ts <dir>");
  const queued = existsSync(join(dir, "items.json")) ? await report(dir) : [];
  output("fix", JSON.stringify(queued));
  console.log(`${queued.length} tickets queued for a fix`);
}
