import type { Target } from "@nwplus/hotfix-targets";
import { slackText } from "@nwplus/hotfix-targets/shared";
import type { Deps } from "./app.ts";
import type { Ticket } from "./store.ts";

const line = (t: Ticket) => `• ${slackText(t.summary)} (\`${t.id}\`)`;

function bySection(tickets: Ticket[]) {
  const groups = new Map<string, Ticket[]>();
  for (const t of tickets) {
    const key = t.section ?? "general";
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups]
    .map(([section, ts]) => `*${slackText(section)}*\n${ts.map(line).join("\n")}`)
    .join("\n");
}

// api: whether the Worker holds the agent's key, which Fix it anyway runs on.
export function digestText(target: Target, tickets: Ticket[], api: boolean) {
  const fresh = tickets.filter((t) => !t.digested_at);
  const opinions = fresh.filter((t) => t.kind === "opinion" && t.state === "routed");
  const art = fresh.filter((t) => t.needs_art && t.state === "routed");
  const open = tickets.filter((t) =>
    ["queued", "running", "pr_open", "merged", "failed", "needs_info"].includes(t.state),
  );
  if (!opinions.length && !art.length && !open.length) return null;

  const parts = [`*${slackText(target.name)} digest*`];
  if (opinions.length) {
    const anyway =
      api && target.areas.some((a) => a.risk !== "never") ? " (each post has Fix it anyway)" : "";
    parts.push(`Design calls for leads${anyway}:\n${bySection(opinions)}`);
  }
  if (art.length) parts.push(`Needs art from the designers:\n${bySection(art)}`);
  if (open.length) {
    parts.push(
      `Open tickets:\n${open.map((t) => `• \`${t.id}\` ${t.state} · ${slackText(t.section ?? "?")} · ${slackText(t.summary)}${t.pr_url ? ` <${t.pr_url}|PR>` : ""}`).join("\n")}`,
    );
  }
  return { text: parts.join("\n\n"), digested: [...opinions, ...art].map((t) => t.id) };
}

const DAY = 86_400_000;

export async function daily(d: Deps, now = new Date()) {
  for (const t of d.targets) {
    if (t.phase === "frozen") continue;
    // The hotfix channel only; any later channels are just for intake.
    const channels = t.slack.channels.slice(0, 1).filter((c) => !c.endsWith("TBD"));

    const expires = t.areas
      .map((a) => a.design?.figma?.token_expires)
      .find((x) => x && x !== "TBD");
    if (expires) {
      const days = Math.round((Date.parse(expires) - now.getTime()) / DAY);
      if (days === 14 || days === 7 || days === 1) {
        for (const channel of channels) {
          await d.slack.call("chat.postMessage", {
            channel,
            text: `${t.slack.leads.map((l) => `<@${l}>`).join(" ")} the Figma token for ${t.name} expires in ${days} days (${expires}). Make a new one and update FIGMA_TOKEN and figma.token_expires (docs/runbook.md).`,
          });
        }
      }
    }

    const open = await d.store.listTickets({ target: t.id, open: true });
    const digest = digestText(t, open, !!d.secrets.anthropic);
    if (!digest) continue;
    for (const channel of channels)
      await d.slack.call("chat.postMessage", { channel, text: digest.text });
    const at = now.toISOString();
    for (const id of digest.digested) await d.store.updateTicket(id, { digested_at: at });
  }
}
