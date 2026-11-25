import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { baseBranch } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { changesSince, type GateResult, gate } from "./gate.ts";
import { api, github, need, post, react, type Ticket } from "./lib.ts";

// What the fix job sends over. It comes from the VM the agent ran on, so it's untrusted input.
type Result = {
  patch: string;
  summary: string;
  agent_ok: boolean;
  agent_error: string | null;
  cost: number;
  gate_ok: boolean;
  gate_reasons: string[];
};

// No pings, no links smuggled in from the agent's text.
export const plain = (s: string) =>
  s
    .replace(/<[!@#][^>]*>/g, "")
    .replace(/@(channel|here|everyone)\b/g, "$1")
    .replace(/https?:\/\/\S+/g, "(link removed)")
    .replace(/@(?=[A-Za-z0-9])/g, "@\u200b")
    .slice(0, 1500);

export function prTitle(section: string | null, summary: string) {
  const first = summary.split(/[;.]/)[0]?.trim() ?? summary;
  const short = first.length > 60 ? `${first.slice(0, 57).trimEnd()}...` : first;
  return `fix(${(section ?? "site").split(", ")[0]}): ${short.charAt(0).toLowerCase()}${short.slice(1)}`;
}

// The repo's own template, minus its GIF line. No reporter names, Slack links or screenshots.
export function prBody(
  template: string | null,
  summary: string,
  ticket: Pick<Ticket, "id">,
  g: Pick<GateResult, "files" | "lines">,
) {
  const description = `${summary}\n\nFrom QA ticket \`${ticket.id}\`. Before and after screenshots are in the ticket's Slack thread.`;
  const other = `Opened as a draft by the hotfix bot. Gate: ${g.files} files, ${g.lines} lines, checks passed.`;
  if (!template) return `## Description\n${description}\n\n## Other considerations\n${other}\n`;
  return template
    .split("\n")
    .filter((l) => !/gif/i.test(l) && !/giphy\.com/.test(l))
    .join("\n")
    .replace(/(## Description\n(?:<!--.*-->\n)?)/, `$1${description}\n`)
    .replace(/(## Other considerations\n(?:<!--.*-->\n)?)/, `$1${other}\n`)
    .trim();
}

function template(checkout: string) {
  for (const p of [
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/pull_request_template.md",
    "PULL_REQUEST_TEMPLATE.md",
  ]) {
    if (existsSync(join(checkout, p))) return readFileSync(join(checkout, p), "utf8");
  }
  return null;
}

const botName = (t: Target) => `${t.name.replace(/\s*\d{4}$/, "")} hotfix bot`;

export const splitMessageId = (id: string) => {
  const i = id.indexOf("-");
  return [id.slice(0, i), id.slice(i + 1)] as const;
};

// Runs on a fresh VM: applies the patch, gates it again with trusted code, then pushes and posts.
// It never runs the patched code, so its tokens never meet anything the agent touched.
async function publish(ticketId: string, checkout: string, result: Result) {
  const t = await api<Ticket>(`/tickets/${ticketId}`);
  if (!t) return;
  const target = getTarget(t.target);
  const area = target.areas.find((a) => a.id === t.area) ?? (target.areas[0] as Area);
  const base = baseBranch(target);
  const followup = !!t.pr_number;
  const thread = t.channel && t.thread_ts ? { channel: t.channel, ts: t.thread_ts } : null;
  const say = (text: string, blocks?: unknown[]) =>
    thread ? post(thread.channel, thread.ts, text, blocks) : null;
  const cost = Math.min(Math.max(Number(result.cost) || 0, 0), target.budgets.per_job_usd * 2);
  if (cost) await api(`/tickets/${t.id}`, { method: "PATCH", body: { add_cost_usd: cost } });

  // A lead may have claimed or closed it while the agent ran.
  if (t.state !== "running")
    return void (await say(`Not publishing: the ticket is ${t.state} now.`));
  if (!t.branch) throw new Error("ticket has no branch");
  const summary = plain(result.summary ?? "");

  const fail = async (why: string) => {
    await api(`/tickets/${t.id}`, {
      method: "PATCH",
      body: { state: followup ? "pr_open" : "failed", error: why.slice(0, 500) },
    });
    const text = `No ${followup ? "new commit" : "PR"}: ${why}.${summary ? `\n${summary}` : ""}`;
    await say(
      text,
      followup
        ? undefined
        : [
            { type: "section", text: { type: "mrkdwn", text } },
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  text: { type: "plain_text", text: "Retry" },
                  action_id: "retry",
                  value: t.id,
                },
              ],
            },
          ],
    );
  };
  if (!result.agent_ok)
    return fail(`the agent stopped (${plain(result.agent_error ?? "unknown")})`);
  if (!result.gate_ok)
    return fail(plain((result.gate_reasons ?? []).join("; ") || "the gate failed"));

  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
  const patchFile = join(mkdtempSync(join(tmpdir(), "patch-")), "change.patch");
  writeFileSync(patchFile, result.patch);
  try {
    git("apply", "--index", "--binary", patchFile);
  } catch {
    return fail("the patch didn't apply");
  }
  const again = gate(changesSince(checkout, `origin/${base}`), area);
  if (!again.ok) return fail(again.reasons.join("; "));

  git("checkout", "-B", t.branch);
  const email = process.env.BOT_EMAIL || "hotfix-bot@users.noreply.github.com";
  git(
    "-c",
    `user.name=${botName(target)}`,
    "-c",
    `user.email=${email}`,
    "commit",
    "-m",
    prTitle(t.section, t.summary),
  );
  // The token goes in the URL for this push only; the checkout never stored credentials.
  git(
    "push",
    `https://x-access-token:${need("GH_TOKEN")}@github.com/${target.repo}.git`,
    `HEAD:refs/heads/${t.branch}`,
  );

  let prUrl = t.pr_url;
  if (!followup) {
    const owner = target.repo.split("/")[0];
    const existing = await github<{ number: number; html_url: string }[]>(
      `/repos/${target.repo}/pulls?head=${owner}:${t.branch}&state=open`,
    );
    const pr =
      existing[0] ??
      (await github<{ number: number; html_url: string }>(`/repos/${target.repo}/pulls`, {
        method: "POST",
        body: {
          title: prTitle(t.section, t.summary),
          head: t.branch,
          base,
          draft: true,
          body: prBody(template(checkout), summary, t, again),
        },
      }));
    prUrl = pr.html_url;
    await api(`/tickets/${t.id}`, {
      method: "PATCH",
      body: {
        state: "pr_open",
        pr_number: pr.number,
        pr_url: pr.html_url,
        pr_opened_at: new Date().toISOString(),
        error: null,
      },
    });
  } else {
    await api(`/tickets/${t.id}`, { method: "PATCH", body: { state: "pr_open" } });
  }
  await say(`${summary || "Fixed."}\n<${prUrl}|Draft PR>${followup ? " (new commit)" : ""}`);
  const [channel, ts] = splitMessageId(t.message_id);
  if (channel && ts) await react(channel, ts, "hammer_and_wrench");
}

if (import.meta.main) {
  const [ticketId, checkout] = process.argv.slice(2);
  if (!ticketId || !checkout)
    throw new Error("usage: publish.ts <ticket> <checkout>  (RESULT in the env)");
  const raw = process.env.RESULT;
  const result: Result = raw
    ? JSON.parse(Buffer.from(raw, "base64").toString("utf8"))
    : {
        patch: "",
        summary: "",
        agent_ok: false,
        agent_error: "the fix job crashed",
        cost: 0,
        gate_ok: false,
        gate_reasons: [],
      };
  await publish(ticketId, checkout, result);
}
