import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { baseBranch, siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { assertRunner } from "./adapters.ts";
import { runAgent, transcriptPath } from "./agent.ts";
import { readPng } from "./frame.ts";
import { cutBand, FIGMA_LINK, loadPack, parseFigmaLink, pickFrame } from "./frames.ts";
import { changesSince, diffSince, gate, runChecks } from "./gate.ts";
import { api, need, output, post, readJson, slack, slug, type Ticket, writeJson } from "./lib.ts";
import { loadMessage } from "./load.ts";
import { assemblePrompt, type Followup, type PromptTicket } from "./prompt.ts";
import { measure } from "./shot.ts";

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

// What the prepare job leaves in the Worker for the fix job: data and Slack file links, no bytes.
export type Inputs = {
  mode: Job["mode"];
  ticket: Ticket;
  base: string;
  branch: string;
  repo: string;
  site_url: string;
  text: string;
  thread: Job["thread"];
  files: { name: string; source: "slack" | "direct"; url: string }[];
  images: number[];
  frame: { file: number; label: string; page: boolean; width: number } | null;
};

// The prepare job: its own VM, never runs the agent or the target's code, so it can hold the
// Slack, Figma and API secrets. The fix job gets only what this stores.
async function prepare(ticketId: string, followupTs?: string): Promise<Inputs | null> {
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
  const tmp = mkdtempSync(join(tmpdir(), "prepare-"));
  const loaded = await loadMessage(ticket.message_id, tmp, { wait: false, download: false });
  const item = JSON.parse(ticket.item || "{}") as {
    image_files?: { name: string; url: string }[];
    state?: string | null;
    same_cause?: string | null;
  };
  const files: Inputs["files"] = [];
  const add = (f: Inputs["files"][number]) => files.push(f) - 1;
  // The ticket's own screenshots, then any from reports folded into it as duplicates.
  const also = (
    JSON.parse(ticket.also || "[]") as { files: { name: string; url: string }[] }[]
  ).flatMap((a) => a.files);
  const images = [...(item.image_files ?? []), ...also]
    .slice(0, 8)
    .map((f) => add({ name: f.name, source: "slack", url: f.url }));

  const thread: Job["thread"] = [];
  let frame: Inputs["frame"] = null;
  if (mode === "followup" && ticket.channel && ticket.thread_ts) {
    const r = await slack<{
      messages: {
        user?: string;
        bot_id?: string;
        text?: string;
        files?: {
          mimetype?: string;
          url_private_download?: string;
          original_w?: number;
          name?: string;
        }[];
      }[];
    }>("conversations.replies", { channel: ticket.channel, ts: ticket.thread_ts, limit: 200 });
    for (const m of r.messages) {
      const author = m.bot_id
        ? "the bot"
        : target.slack.leads.includes(m.user ?? "")
          ? "lead"
          : "member";
      thread.push({ author, text: m.text ?? "" });
    }
    // A frame a designer drops in the thread overrides the pack: an image, or a Figma link.
    const latest = r.messages.filter((m) => !m.bot_id).at(-1);
    const png = latest?.files?.find((f) => f.mimetype === "image/png" && f.url_private_download);
    const figma = latest?.text?.match(FIGMA_LINK)?.[0];
    if (png?.url_private_download) {
      const n = add({
        name: png.name ?? "frame.png",
        source: "slack",
        url: png.url_private_download,
      });
      frame = { file: n, label: "frame from the thread", page: false, width: png.original_w ?? 0 };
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
        // Figma's render URL is a short-lived signed link, so the fix job can fetch it directly.
        if (url)
          frame = {
            file: add({ name: "figma.png", source: "direct", url }),
            label: "frame from the Figma link",
            page: false,
            width: 0,
          };
      }
    }
  }
  if (!frame && ticket.section) {
    const { pack } = await loadPack(target, area);
    const section = ticket.section.split(", ")[0] as string;
    const picked = pickFrame(
      pack,
      section,
      ticket.device === "phone" ? "phone" : "desktop",
      item.state,
    );
    if (picked?.file.url) {
      const n = add({ name: picked.file.name, source: "slack", url: picked.file.url });
      frame = { file: n, label: picked.label, page: picked.page, width: picked.file.width };
    }
  }

  const branch =
    ticket.branch ??
    branchName(item.same_cause ?? ticket.section ?? "site", ticket.summary, ticket.id);
  // Settled here, before the agent runs: publish trusts the ticket, not the agent's VM.
  if (!ticket.branch) await api(`/tickets/${ticket.id}`, { method: "PATCH", body: { branch } });
  const inputs: Inputs = {
    mode,
    ticket: { ...ticket, branch },
    base: baseBranch(target),
    branch,
    repo: target.repo,
    site_url: siteUrl(target, area),
    text: loaded?.text ?? ticket.summary,
    thread,
    files,
    images,
    frame,
  };
  await api(`/tickets/${ticket.id}/inputs`, { method: "PUT", body: inputs });
  return inputs;
}

const grantFile = () => join(need("RUNNER_TEMP"), "hotfix-grant");

// The fix job, which holds no secrets: trade the run's OIDC token for this ticket's grant, then
// pull the inputs and files through the Worker and cut the frame's band locally.
async function fetchInputs(ticketId: string, dir: string) {
  const worker = need("WORKER_URL");
  const oidc = await fetch(`${need("ACTIONS_ID_TOKEN_REQUEST_URL")}&audience=hotfix-bot`, {
    headers: { authorization: `Bearer ${need("ACTIONS_ID_TOKEN_REQUEST_TOKEN")}` },
  });
  if (!oidc.ok) throw new Error(`oidc ${oidc.status}`);
  const { value } = (await oidc.json()) as { value: string };
  const ex = await fetch(`${worker}/oidc/exchange`, {
    method: "POST",
    headers: { authorization: `Bearer ${value}`, "content-type": "application/json" },
    body: JSON.stringify({ ticket_id: ticketId }),
  });
  if (!ex.ok) throw new Error(`exchange ${ex.status}`);
  const { token } = (await ex.json()) as { token: string };
  writeFileSync(grantFile(), token, { mode: 0o600 });

  const auth = { authorization: `Bearer ${token}` };
  const { inputs } = (await (await fetch(`${worker}/grant/inputs`, { headers: auth })).json()) as {
    inputs: Inputs;
  };
  mkdirSync(join(dir, "images"), { recursive: true });
  const paths: string[] = [];
  for (const [n, f] of inputs.files.entries()) {
    const res =
      f.source === "slack"
        ? await fetch(`${worker}/grant/files/${n}`, { headers: auth })
        : await fetch(f.url);
    const path = join(dir, "images", `${n}-${basename(f.name).replace(/[^\w.-]/g, "_")}`);
    if (res.ok) writeFileSync(path, Buffer.from(await res.arrayBuffer()));
    paths.push(res.ok ? path : "");
  }
  let frame: Job["frame"] = null;
  const fp = inputs.frame ? paths[inputs.frame.file] : "";
  if (inputs.frame && fp) {
    const width = inputs.frame.width || readPng(fp).width;
    const bounds = inputs.frame.page
      ? await measure({
          url: inputs.site_url,
          viewport: { width, height: 900 },
          section: (inputs.ticket.section ?? "").split(", ")[0],
        })
      : null;
    cutBand(fp, inputs.frame.page, bounds?.found ? bounds : null, join(dir, "frame.png"));
    frame = { path: join(dir, "frame.png"), width, label: inputs.frame.label };
  }
  const job: Job = {
    mode: inputs.mode,
    ticket: inputs.ticket,
    base: inputs.base,
    branch: inputs.branch,
    images: inputs.images.map((n) => paths[n] ?? "").filter(Boolean),
    frame,
    thread: inputs.thread,
    text: inputs.text,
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
  const token = readFileSync(grantFile(), "utf8").trim();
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
      `${url}/grant/upload/file?name=${encodeURIComponent(basename(f.path))}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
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
    await fetch(`${url}/grant/upload/complete`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        files,
        comment: `${job.frame ? "Design / " : ""}Before / After at ${main?.size ?? "the report's size"}`,
      }),
    });
  }
  return summary;
}

if (import.meta.main) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "prepare" && a) {
    const inputs = await prepare(a, b).catch(async (e: unknown) => {
      // Don't leave it stuck in running; failed has a Retry button.
      await api(`/tickets/${a}`, {
        method: "PATCH",
        body: { state: "failed", error: "prepare failed" },
      }).catch(() => null);
      throw e;
    });
    output("go", inputs ? "true" : "false");
    if (inputs) {
      output("repo", inputs.repo);
      output("repo_name", inputs.repo.split("/")[1] as string);
      output("ref", inputs.mode === "followup" ? inputs.branch : inputs.base);
      output("base", inputs.base);
    }
  } else if (cmd === "fetch" && a && b) {
    const job = await fetchInputs(a, b);
    console.log(
      `fetched ${job.images.length} images${job.frame ? ` and the ${job.frame.label} frame` : ""}`,
    );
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
      "usage: fix.ts prepare <ticket> [followup ts] | fetch <ticket> <dir> | agent <dir> <checkout> | gate <dir> <checkout> | send <dir>",
    );
    process.exit(1);
  }
}
