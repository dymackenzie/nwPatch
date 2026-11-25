import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { baseBranch, siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { assertRunner } from "./adapters.ts";
import { runAgent, transcriptPath } from "./agent.ts";
import { readPng } from "./frame.ts";
import { FIGMA_LINK, frameFor, loadPack, parseFigmaLink } from "./frames.ts";
import { changesSince, diffSince, gate, runChecks } from "./gate.ts";
import {
  api,
  need,
  output,
  post,
  readJson,
  slack,
  slackDownload,
  slug,
  type Ticket,
  writeJson,
} from "./lib.ts";
import { loadMessage } from "./load.ts";
import { assemblePrompt, type Followup, type PromptTicket } from "./prompt.ts";

export const branchName = (section: string, summary: string, id: string) =>
  `hotfix/${slug(section, 20)}-${slug(summary, 28)}-${id}`;

export function runAgentStep(o: {
  target: Target;
  area: Area;
  ticket: PromptTicket;
  cwd: string;
  reportDir: string;
  images: string[];
  frame: { path: string; width: number; label: string } | null;
  followup?: Followup;
  transcript: string;
}) {
  mkdirSync(join(o.reportDir, "shots"), { recursive: true });
  const prompt = assemblePrompt({ ...o, reportDir: o.reportDir });
  writeFileSync(join(o.reportDir, "prompt.md"), prompt);
  return runAgent({
    prompt,
    cwd: o.cwd,
    reportDir: o.reportDir,
    budgetUsd: o.target.budgets.per_job_usd,
    transcript: o.transcript,
  });
}

export function gateStep(o: { area: Area; cwd: string; base: string; reportDir: string }) {
  const result = gate(changesSince(o.cwd, o.base), o.area);
  const failedChecks = result.ok ? runChecks(o.cwd, o.area.build.checks) : [];
  if (failedChecks.length) result.reasons.push(`checks failed: ${failedChecks.join(", ")}`);
  result.ok = result.ok && failedChecks.length === 0;
  writeFileSync(join(o.reportDir, "diff.patch"), diffSince(o.cwd, o.base));
  writeFileSync(
    join(o.reportDir, "gate.json"),
    JSON.stringify({ ...result, failedChecks }, null, 2),
  );
  return { gate: result, failedChecks };
}

export function collect(reportDir: string) {
  const dir = join(reportDir, "shots");
  const shots = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".png"))
        .sort()
    : [];
  const summaryPath = join(reportDir, "summary.md");
  const summary = existsSync(summaryPath) ? readFileSync(summaryPath, "utf8").trim() : "";
  return { shots: shots.map((f) => join(dir, f)), summary };
}

// before/after pairs for Slack, the report's viewport first.
export function shotPairs(shots: string[], viewport: string | null) {
  const name = (p: string) => p.split("/").pop() ?? "";
  const sizes = [
    ...new Set(
      shots.map((p) => name(p).match(/^(?:before|after)-(\d+x\d+)\.png$/)?.[1]).filter(Boolean),
    ),
  ] as string[];
  sizes.sort((a, b) => (a === viewport ? -1 : b === viewport ? 1 : 0));
  return sizes.map((size) => ({
    size,
    before: shots.find((p) => name(p) === `before-${size}.png`),
    after: shots.find((p) => name(p) === `after-${size}.png`),
  }));
}

// The CI steps of the fix job, each with only its own secrets (see .github/workflows/ticket.yml).
type Job = {
  mode: "fix" | "followup";
  ticket: Ticket;
  base: string;
  branch: string;
  images: string[];
  frame: { path: string; width: number; label: string } | null;
  thread: { author: string; text: string }[];
  text: string;
};

async function prepare(ticketId: string, dir: string, followupTs?: string) {
  const ticket = await api<Ticket>(`/tickets/${ticketId}`);
  if (!ticket) return null;
  const target = getTarget(ticket.target);
  assertRunner(target);
  const area = target.areas.find((a) => a.id === ticket.area) ?? (target.areas[0] as Area);
  const mode = followupTs ? "followup" : "fix";
  const say = (text: string) =>
    ticket.channel && ticket.thread_ts ? post(ticket.channel, ticket.thread_ts, text) : null;

  if (mode === "fix") {
    if (ticket.state !== "queued") return null;
    // Never a second PR for the same ticket: previews are capped at 50 channels per site.
    if (ticket.pr_number) return null;
    const forced = ticket.force === 1;
    const s = await api<{ paused: boolean; spent_today: number; per_day_usd: number }>(
      `/state/${target.id}`,
    );
    const blocked =
      (!forced && ticket.kind !== "site-bug" && `it's a ${ticket.kind} ticket`) ||
      (!forced && area.risk !== "auto" && `this area is set to ${area.risk}`) ||
      (!forced && s.paused && "the bot is paused") ||
      (!forced && s.spent_today >= s.per_day_usd && "today's budget is used up") ||
      (target.phase === "frozen" && "the site is archived");
    if (blocked) {
      await api(`/tickets/${ticket.id}`, {
        method: "PATCH",
        body: { state: "failed", error: blocked },
      });
      await say(`Not starting a job: ${blocked}. A lead can press Fix it anyway.`);
      return null;
    }
  } else if (ticket.state !== "pr_open" || !ticket.branch) {
    return null;
  }

  await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { state: "running" } });
  const loaded = await loadMessage(ticket.message_id, dir, { wait: false });
  const item = JSON.parse(ticket.item || "{}") as {
    images?: number[];
    state?: string | null;
    same_cause?: string | null;
  };
  const seen = (loaded?.files ?? []).filter((f) => f.path);
  const images = (item.images ?? []).map((i) => seen[i]?.path).filter((p): p is string => !!p);

  const thread: Job["thread"] = [];
  let frame: Job["frame"] = null;
  if (mode === "followup" && ticket.channel && ticket.thread_ts) {
    const r = await slack<{
      messages: {
        ts: string;
        user?: string;
        bot_id?: string;
        text?: string;
        files?: { mimetype?: string; url_private_download?: string; original_w?: number }[];
      }[];
    }>("conversations.replies", { channel: ticket.channel, ts: ticket.thread_ts, limit: 200 });
    for (const m of r.messages)
      thread.push({
        author: m.bot_id
          ? "the bot"
          : target.slack.leads.includes(m.user ?? "")
            ? "lead"
            : "member",
        text: m.text ?? "",
      });
    // A frame a designer drops in the thread overrides the pack: an image, or a Figma link.
    const latest = r.messages.filter((m) => !m.bot_id).at(-1);
    const png = latest?.files?.find((f) => f.mimetype === "image/png" && f.url_private_download);
    const figma = latest?.text?.match(FIGMA_LINK)?.[0];
    if (png?.url_private_download) {
      writeFileSync(join(dir, "frame.png"), await slackDownload(png.url_private_download));
      frame = {
        path: join(dir, "frame.png"),
        width: png.original_w ?? 0,
        label: "frame from the thread",
      };
    } else if (figma && process.env.FIGMA_TOKEN) {
      const link = parseFigmaLink(figma);
      if (link?.node) {
        const res = await fetch(
          `https://api.figma.com/v1/images/${link.file}?ids=${encodeURIComponent(link.node)}&format=png&scale=1`,
          { headers: { "x-figma-token": process.env.FIGMA_TOKEN } },
        );
        const url = res.ok
          ? ((await res.json()) as { images: Record<string, string> }).images[link.node]
          : null;
        if (url) {
          writeFileSync(
            join(dir, "frame.png"),
            Buffer.from(await (await fetch(url)).arrayBuffer()),
          );
          frame = { path: join(dir, "frame.png"), width: 0, label: "frame from the Figma link" };
        }
      }
    }
    if (frame && !frame.width) frame.width = readPng(frame.path).width;
  }
  if (!frame && ticket.section) {
    const { pack } = await loadPack(target, area);
    const section = ticket.section.split(", ")[0] as string;
    frame = (
      await frameFor(
        pack,
        { section, device: ticket.device ?? "unknown", state: item.state },
        siteUrl(target, area),
        join(dir, "frame.png"),
      )
    ).frame;
  }

  const base = baseBranch(target);
  const branch =
    ticket.branch ??
    branchName(item.same_cause ?? ticket.section ?? "site", ticket.summary, ticket.id);
  // Both settled here, before the agent runs: publish trusts the ticket, not the agent's VM.
  if (!ticket.branch) await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { branch } });
  const { token } = await api<{ token: string }>(`/tickets/${ticket.id}/upload-token`, {
    method: "POST",
  });
  writeFileSync(join(process.env.RUNNER_TEMP ?? dir, "upload-token"), token);
  const job: Job = {
    mode,
    ticket,
    base,
    branch,
    images,
    frame,
    thread,
    text: loaded?.text ?? ticket.summary,
  };
  writeJson(join(dir, "job.json"), job);
  return job;
}

const toPrompt = (j: Job): PromptTicket => ({
  id: j.ticket.id,
  kind: j.ticket.kind,
  sections: (j.ticket.section ?? "site").split(", "),
  summary: j.ticket.summary,
  text: j.text,
  device: j.ticket.device,
  browser: j.ticket.browser,
  viewport: j.ticket.viewport,
  forced: j.ticket.force === 1,
});

// Screenshots go to the ticket thread through the Worker's relay, since this VM has no Slack token.
async function send(dir: string, job: Job) {
  const token = readFileSync(join(process.env.RUNNER_TEMP ?? dir, "upload-token"), "utf8").trim();
  const url = need("WORKER_URL");
  const { shots, summary } = collect(dir);
  const [main] = shotPairs(shots, job.ticket.viewport);
  const set = [
    ...(job.frame ? [{ path: job.frame.path, title: `Design (${job.frame.label})` }] : []),
    ...(main?.before ? [{ path: main.before, title: `Before ${main.size}` }] : []),
    ...(main?.after ? [{ path: main.after, title: `After ${main.size}` }] : []),
  ];
  const files: { id: string; title: string }[] = [];
  for (const f of set) {
    const body = readFileSync(f.path);
    const res = await fetch(
      `${url}/upload/${job.ticket.id}/file?name=${encodeURIComponent(basename(f.path))}`,
      {
        method: "POST",
        headers: {
          authorization: `Upload ${token}`,
          "content-type": "image/png",
          "content-length": String(body.length),
        },
        body,
      },
    );
    if (res.ok)
      files.push({ id: ((await res.json()) as { file_id: string }).file_id, title: f.title });
  }
  if (files.length) {
    await fetch(`${url}/upload/${job.ticket.id}/complete`, {
      method: "POST",
      headers: { authorization: `Upload ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files,
        comment: `${job.frame ? "Design / " : ""}Before / After at ${main?.size ?? "the report's size"}`,
      }),
    });
  }
  return summary;
}

if (import.meta.main) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "prepare" && a && b) {
    const job = await prepare(a, b, c).catch(async (e: unknown) => {
      // Don't leave it stuck in running; failed has a Retry button.
      await api(`/tickets/${a}`, {
        method: "PATCH",
        body: { state: "failed", error: "prepare failed" },
      }).catch(() => null);
      throw e;
    });
    output("go", job ? "true" : "false");
    if (job) {
      const repo = getTarget(job.ticket.target).repo;
      output("repo", repo);
      output("repo_name", repo.split("/")[1] as string);
      output("ref", job.mode === "followup" ? job.branch : job.base);
      output("base", job.base);
    }
  } else if ((cmd === "agent" || cmd === "gate" || cmd === "send") && a && (b || cmd === "send")) {
    const dir = a;
    const job = readJson<Job>(join(dir, "job.json"));
    const target = getTarget(job.ticket.target);
    const area = target.areas.find((x) => x.id === job.ticket.area) ?? (target.areas[0] as Area);
    if (cmd === "agent") {
      const cwd = b as string;
      const followup =
        job.mode === "followup"
          ? { thread: job.thread, diff: diffSince(cwd, `origin/${job.base}`) }
          : undefined;
      const run = await runAgentStep({
        target,
        area,
        ticket: toPrompt(job),
        cwd,
        reportDir: dir,
        images: job.images,
        frame: job.frame,
        followup,
        transcript: transcriptPath(dir),
      });
      writeJson(join(dir, "agent.json"), run);
      console.log(`agent ${run.ok ? "finished" : "failed"} in ${run.turns} turns`);
    } else if (cmd === "gate") {
      const cwd = b as string;
      const { gate } = gateStep({ area, cwd, base: `origin/${job.base}`, reportDir: dir });
      // Only this run's change; a follow-up's earlier commits are already on the branch.
      writeFileSync(
        join(dir, "change.patch"),
        execFileSync("git", ["diff", "--binary", "HEAD"], { cwd, encoding: "utf8" }),
      );
      console.log(
        `gate ${gate.ok ? "passed" : "failed"}: ${gate.files} files, ${gate.lines} lines`,
      );
    } else {
      const summary = await send(dir, job).catch(() => collect(dir).summary);
      const agent = existsSync(join(dir, "agent.json"))
        ? readJson<{ ok: boolean; error: string | null; cost: number }>(join(dir, "agent.json"))
        : { ok: false, error: "agent didn't run", cost: 0 };
      const gate = existsSync(join(dir, "gate.json"))
        ? readJson<{ ok: boolean; reasons: string[] }>(join(dir, "gate.json"))
        : { ok: false, reasons: ["the gate didn't run"] };
      const patch = existsSync(join(dir, "change.patch"))
        ? readFileSync(join(dir, "change.patch"), "utf8")
        : "";
      const result = {
        patch,
        summary: summary.slice(0, 1500),
        agent_ok: agent.ok,
        agent_error: agent.error,
        cost: agent.cost,
        gate_ok: gate.ok,
        gate_reasons: gate.reasons,
      };
      const encoded = Buffer.from(JSON.stringify(result)).toString("base64");
      // Job outputs cap at 1 MB; a patch that big is far past max_diff anyway.
      output(
        "result",
        encoded.length < 900_000
          ? encoded
          : Buffer.from(
              JSON.stringify({
                ...result,
                patch: "",
                gate_ok: false,
                gate_reasons: ["the patch is too big"],
              }),
            ).toString("base64"),
      );
    }
  } else {
    console.error(
      "usage: fix.ts prepare <ticket> <dir> [followup ts] | agent <dir> <checkout> | gate <dir> <checkout> | send <dir>",
    );
    process.exit(1);
  }
}
