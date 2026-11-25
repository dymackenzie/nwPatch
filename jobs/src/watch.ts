import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget, loadTargets } from "@nwplus/hotfix-targets/load";
import { previews } from "./adapters.ts";
import { api, github, post, react, slackUpload, type Ticket } from "./lib.ts";
import { splitMessageId } from "./publish.ts";
import { shot } from "./shot.ts";
import { PHONE, parseViewport } from "./viewport.ts";

type Pr = {
  state: "open" | "closed";
  merged: boolean;
  merge_commit_sha: string | null;
  base: { ref: string };
};
const PREVIEW_GRACE = 15 * 60_000;

async function screenshot(url: string, t: Ticket, title: string) {
  if (!t.channel || !t.thread_ts) return;
  const out = join(mkdtempSync(join(tmpdir(), "watch-")), "shot.png");
  const viewport = parseViewport(t.viewport) ?? PHONE;
  const section = t.section?.split(", ")[0];
  try {
    await shot({
      url,
      viewport,
      section,
      out,
      browser: t.device === "phone" ? "webkit" : "chromium",
    });
    await slackUpload(t.channel, t.thread_ts, [{ path: out, title }], title);
  } catch {
    // A missing screenshot isn't worth failing the watcher over.
  }
}

// One source message can hold many tickets; its reaction follows all of them.
export async function syncReactions(messageId: string) {
  const tickets = await api<Ticket[]>(`/tickets?message_id=${encodeURIComponent(messageId)}`);
  const [channel, ts] = splitMessageId(messageId);
  if (!tickets.length || !channel || !ts) return;
  const anyOpen = tickets.some((t) => t.state === "pr_open");
  const done = tickets.every((t) => t.state === "live" || t.state === "closed");
  await react(channel, ts, "hammer_and_wrench", anyOpen);
  if (done) await react(channel, ts, "white_check_mark");
}

async function syncPr(target: Target) {
  const { prod, staging } = target.branches;
  const owner = target.repo.split("/")[0];
  const open = await github<unknown[]>(
    `/repos/${target.repo}/pulls?head=${owner}:${prod}&base=${staging}&state=open`,
  );
  if (open.length) return; // the open one picks up new commits by itself
  await github(`/repos/${target.repo}/pulls`, {
    method: "POST",
    body: {
      title: `chore: sync ${prod} into ${staging}`,
      head: prod,
      base: staging,
      body: "Hotfixes merged into prod, brought back into staging. Opened by the hotfix bot.",
    },
  }).catch(() => null); // nothing to sync is a 422; fine
}

export async function watch(t: Ticket, now = Date.now()) {
  const target = getTarget(t.target);
  const area = target.areas.find((a) => a.id === t.area) ?? (target.areas[0] as Area);
  if (!t.pr_number) return;
  const pr = await github<Pr>(`/repos/${target.repo}/pulls/${t.pr_number}`);
  const say = (text: string) =>
    t.channel && t.thread_ts ? post(t.channel, t.thread_ts, text) : null;

  if (pr.state === "closed" && !pr.merged) {
    if (t.state === "pr_open") {
      await api(`/tickets/${t.id}`, { method: "PATCH", body: { state: "closed" } });
      await say("The PR was closed without merging, so this ticket is closed.");
      await syncReactions(t.message_id);
    }
    return;
  }

  if (pr.state === "open" && t.state === "pr_open") {
    if (!t.preview_url) {
      const url = await previews[area.preview](target.repo, t.pr_number);
      if (url) {
        await api(`/tickets/${t.id}`, { method: "PATCH", body: { preview_url: url } });
        await say(`Preview: ${url}`);
        if (area.deployed_screenshots === "preview-and-live")
          await screenshot(url, t, `Preview at ${t.viewport ?? "393x852"}`);
      } else if (
        !t.preview_warned &&
        t.pr_opened_at &&
        now - Date.parse(t.pr_opened_at) > PREVIEW_GRACE
      ) {
        await api(`/tickets/${t.id}`, { method: "PATCH", body: { preview_warned: 1 } });
        await say(
          "No preview link after 15 minutes. The shared preview site may be out of channels (50 max), so check the PR's checks.",
        );
      }
    }
    return;
  }

  if (pr.merged && t.state === "pr_open") {
    await api(`/tickets/${t.id}`, { method: "PATCH", body: { state: "merged" } });
    t.state = "merged";
    await say("Merged. Waiting for the deploy.");
  }
  if (t.state === "merged" && pr.merge_commit_sha && area.deploy_workflow) {
    const runs = await github<{ workflow_runs: { status: string; conclusion: string | null }[] }>(
      `/repos/${target.repo}/actions/workflows/${area.deploy_workflow}/runs?branch=${pr.base.ref}&head_sha=${pr.merge_commit_sha}`,
    );
    const run = runs.workflow_runs[0];
    if (run?.status !== "completed") return;
    if (run.conclusion !== "success") {
      await api(`/tickets/${t.id}`, {
        method: "PATCH",
        body: { state: "failed", error: "deploy failed" },
      });
      await say("The deploy after the merge failed. Check the repo's deploy workflow.");
      return;
    }
    await api(`/tickets/${t.id}`, { method: "PATCH", body: { state: "live" } });
    const live = siteUrl(target, area);
    await say(`Live on ${live}`);
    if (area.deployed_screenshots !== "never") await screenshot(live, t, "Live");
    await syncReactions(t.message_id);
    if (target.phase === "live") await syncPr(target);
  }
}

if (import.meta.main) {
  const id = process.argv[2];
  let tickets: Ticket[];
  if (id && id !== "all") {
    const t = await api<Ticket>(`/tickets/${id}`);
    tickets = t ? [t] : [];
  } else {
    // The cron backstop: every open PR and merged ticket on every live target.
    tickets = [];
    for (const t of loadTargets().filter((x) => x.phase !== "frozen")) {
      tickets.push(
        ...(await api<Ticket[]>(`/tickets?target=${t.id}&open=1`)).filter(
          (x) => x.state === "pr_open" || x.state === "merged",
        ),
      );
    }
  }
  for (const t of tickets) {
    try {
      await watch(t);
    } catch (e) {
      console.error(`watch ${t.id}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
}
