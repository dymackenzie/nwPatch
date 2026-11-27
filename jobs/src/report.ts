import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { slackText } from "@nwplus/hotfix-targets/shared";
import { api, post, react, readJson, slack, type Ticket } from "./lib.ts";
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

// Where a new ticket starts. Only an auto, unpaused, in-budget site bug gets queued by itself.
export function startState(kind: string, area: Area, s: State) {
  if (kind === "needs_info") return { state: "needs_info", note: null };
  if (kind !== "site-bug") return { state: "routed", note: null };
  if (area.risk === "never")
    return {
      state: "routed",
      note: "Fixes are off for this site right now, so this one stays with the leads.",
    };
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

const button = (text: string, action_id: string, value: string) => ({
  type: "button",
  text: { type: "plain_text", text },
  action_id,
  value,
});

// extra lines are the bot's own text (already escaped where they quote anything).
// Whether any lead has connected a Claude plan (the Worker holds the list).
// A failed check means no plan button, never a lost ticket post.
export const plansOn = async () =>
  api<{ on: boolean } | null>("/plans")
    .then((r) => r?.on === true)
    .catch(() => false);

// Runs on the presser's own plan; the Worker refuses anyone who hasn't connected one.
export const planButton = (id: string) => button("Fix with my Claude plan", "fix_subscription", id);

// plan: add the button a lead with a connected Claude plan presses to run the fix on it.
// fixes: false for an area on risk never, which offers nothing that starts a fix.
export function ticketBlocks(
  t: Pick<Ticket, "id" | "kind" | "section" | "device" | "viewport" | "summary" | "state">,
  extra: string[],
  link: string | null,
  plan = false,
  fixes = true,
) {
  const where = [t.section, t.device && t.device !== "unknown" ? t.device : null, t.viewport]
    .filter(Boolean)
    .join(" · ");
  const blocks: unknown[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${LABEL[t.kind] ?? t.kind}* · ${slackText(where)} · \`${t.id}\`\n> ${slackText(t.summary)}`,
      },
    },
  ];
  const context = [...extra, link ? `<${link}|Source message>` : null].filter(Boolean);
  if (context.length)
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: context.join(" · ") }] });
  const actions: unknown[] = [];
  if (t.state === "routed" || t.state === "triaged") {
    if (fixes) actions.push(button("Fix it anyway", "fix_anyway", t.id));
    actions.push(button("Not a bug", "not_a_bug", t.id));
  }
  if (t.state === "failed" && fixes) actions.push(button("Retry", "retry", t.id));
  if (plan && fixes && ["routed", "triaged", "queued", "failed"].includes(t.state))
    actions.push(planButton(t.id));
  if (actions.length) blocks.push({ type: "actions", elements: actions });
  return blocks;
}

function statusText(open: OpenTicket[], fixes: boolean) {
  if (!fixes)
    return `Right now: ${open.length} open, all with the leads. Fixes are off for this site right now, so each one is fixed by hand.`;
  const n = (s: string[]) => open.filter((t) => s.includes(t.state)).length;
  return `Right now: ${n(["pr_open"])} with a fix ready for review, ${n(["merged"])} merged and waiting on the deploy, ${n(["queued", "running", "triaged"])} being worked on, ${n(["routed", "needs_info", "claimed", "failed"])} with a person. Fixes go up once they're reviewed and merged.`;
}

// The later reports folded into a ticket. An entry also marks its message as counted.
const alsoOf = (t: Ticket) =>
  JSON.parse(t.also || "[]") as { message_id: string; files: { name: string; url: string }[] }[];

// The Slack files behind an item's image indexes.
export function imageRefs(r: Pick<Loaded, "files">, indexes: number[]) {
  const seen = r.files.filter((f) => f.path);
  return indexes.flatMap((i) => {
    const f = seen[i];
    return f?.url ? [{ name: f.name ?? "image", url: f.url }] : [];
  });
}

export async function report(dir: string) {
  const r = readJson<Loaded>(join(dir, "report.json"));
  const t = readJson<Triaged>(join(dir, "items.json"));
  const open = readJson<OpenTicket[]>(join(dir, "open.json"));
  const target: Target = getTarget(r.target);
  const thread = r.thread_ts ?? r.ts;

  if (target.phase === "frozen") {
    if (t.items.length)
      await post(
        r.channel,
        thread,
        `${slackText(target.name)} is archived for the season, so the bot isn't taking fixes for it.`,
      );
    await api(`/messages/${encodeURIComponent(r.message_id)}/triaged`, { method: "POST" });
    return;
  }

  // A lead's word in the thread closes or claims a ticket, and only a move that worked gets announced.
  for (const a of t.actions) {
    const ticket = a.ticket ? await api<Ticket>(`/tickets/${a.ticket}`) : null;
    if (!ticket) continue;
    const to = a.action === "close" ? "closed" : "claimed";
    const moved = await api(`/tickets/${ticket.id}`, {
      method: "PATCH",
      body: { state: to, claimed_by: to === "claimed" ? r.user : undefined },
    })
      .then(() => true)
      .catch(() => false);
    if (moved && ticket.channel && ticket.thread_ts) {
      await post(
        ticket.channel,
        ticket.thread_ts,
        to === "closed"
          ? `Closed after <@${r.user}>'s reply in the QA thread.`
          : `<@${r.user}> has this one, so the bot won't start a job.`,
      );
    }
  }

  if (t.status_question)
    await post(
      r.channel,
      thread,
      statusText(
        open,
        target.areas.some((a) => a.risk !== "never"),
      ),
    );

  const state = await api<State>(`/state/${target.id}`);
  const hotfix = target.slack.channels[0] as string;
  const topLevelHere = !r.thread_ts && r.channel === hotfix;
  const reportable = t.items.filter((it) => it.kind !== "duplicate" && it.kind !== "not_site");
  const plan = await plansOn();
  const link = (
    await slack<{ permalink: string }>("chat.getPermalink", {
      channel: r.channel,
      message_ts: r.ts,
    })
  ).permalink;
  // An answer to the bot's question is about the ticket that asked it. If that ticket has left
  // needs_info, it already took this answer (a resend after a half-finished run) or moved on.
  const asked = r.ticket ? await api<Ticket>(`/tickets/${r.ticket}`) : null;
  let answering = asked?.state === "needs_info" ? asked : null;
  let answered = !!asked && !answering;
  let created = 0;

  for (const [index, it] of t.items.entries()) {
    if (it.kind === "not_site") continue;
    // A design item the check never got to goes to the leads rather than nowhere.
    const unchecked = it.kind === "design" && !it.design_reason;
    if (unchecked) it.kind = "opinion";
    const dupe = it.duplicate_of ? await api<Ticket>(`/tickets/${it.duplicate_of}`) : null;
    const images = imageRefs(r, it.images);
    if (it.kind === "duplicate" && dupe && dupe.state !== "needs_info") {
      // Same problem again: its screenshots join the first ticket instead of opening another, and a
      // resend finds its message already counted there.
      if (alsoOf(dupe).some((a) => a.message_id === r.message_id)) continue;
      const also = [...alsoOf(dupe), { message_id: r.message_id, files: images }];
      await api(`/tickets/${dupe.id}`, { method: "PATCH", body: { also: JSON.stringify(also) } });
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
      kind: it.kind === "needs_info" || it.kind === "duplicate" ? "site-bug" : it.kind,
      section: it.sections.join(", "),
      device: it.device,
      browser: it.browser,
      viewport: it.viewport,
      summary: it.summary,
      item: JSON.stringify({ ...it, image_files: images }),
      needs_art: it.needs_art ? 1 : 0,
    };
    const extra = [
      it.design_reason && !unchecked ? `Design check: ${slackText(it.design_reason)}` : null,
      unchecked ? "Design check unavailable, so this went to the leads" : null,
      it.needs_art ? "Needs art from the designers" : null,
      images.some((f) => f.name.endsWith("(still)"))
        ? "This came from a recording. If its still doesn't show the problem, a screenshot helps"
        : null,
      it.kind === "content" && area.content
        ? `<@${area.content.owner}> this lives in the CMS (${slackText(area.content.cms)})`
        : null,
      start.note,
    ].filter((x): x is string => !!x);

    if (answered) {
      answered = false;
      continue;
    }
    // The first item of an answer updates the ticket that asked (or the one triage matched it to).
    const update = answering ?? (dupe?.state === "needs_info" ? dupe : null);
    if (update) {
      answering = null;
      const counted =
        update === dupe
          ? { also: JSON.stringify([...alsoOf(dupe), { message_id: r.message_id, files: [] }]) }
          : {};
      const body = {
        ...fields,
        ...counted,
        ...(start.state === update.state ? {} : { state: start.state }),
      };
      const ticket = await api<Ticket>(`/tickets/${update.id}`, { method: "PATCH", body });
      if (update.channel && update.thread_ts)
        await post(
          update.channel,
          update.thread_ts,
          "Thanks, that's enough to go on.",
          ticketBlocks(ticket, extra, link, plan, area.risk !== "never"),
        );
      continue;
    }

    // Keyed on the message and the item's place in it, so a re-run finds what it made last time.
    const ticket = await api<Ticket & { created: boolean }>("/tickets", {
      method: "POST",
      body: {
        ...fields,
        ticket_key: `${r.message_id}#${index}`,
        message_id: r.message_id,
        target: target.id,
        state: start.state,
      },
    });
    if (!ticket.created && ticket.post_ts) continue;
    created++;

    if (it.kind === "needs_info") {
      // Ask where the reporter is; the answer comes back through triage, tied to this ticket.
      const q = await post(
        r.channel,
        thread,
        slackText(it.question ?? "Which section is this, and on what screen?"),
      );
      await api(`/tickets/${ticket.id}`, {
        method: "PATCH",
        body: { channel: r.channel, thread_ts: thread, post_ts: q.ts },
      });
      continue;
    }
    // A single report posted in the hotfix channel keeps its own thread; anything else gets a post.
    const single = topLevelHere && reportable.length === 1;
    const fallback = slackText(ticket.summary);
    const posted = single
      ? await post(
          r.channel,
          r.ts,
          fallback,
          ticketBlocks(ticket, extra, null, plan, area.risk !== "never"),
        )
      : await post(
          hotfix,
          null,
          fallback,
          ticketBlocks(ticket, extra, link, plan, area.risk !== "never"),
        );
    await api(`/tickets/${ticket.id}`, {
      method: "PATCH",
      body: single
        ? { channel: r.channel, thread_ts: r.ts, post_ts: posted.ts }
        : { channel: hotfix, thread_ts: posted.ts, post_ts: posted.ts },
    });
  }

  if (created) await react(r.channel, r.ts, "robot_face");
  await api(`/messages/${encodeURIComponent(r.message_id)}/triaged`, { method: "POST" });
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: report.ts <dir>");
  if (existsSync(join(dir, "items.json"))) await report(dir);
}
