import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runClaude } from "./model.ts";

export const ALLOWED_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(pnpm *)",
  "Bash(node *)",
  "Bash(npx playwright *)",
  "Bash(git status*)",
  "Bash(git diff*)",
];

function readGrant(base: NodeJS.ProcessEnv) {
  const f = base.RUNNER_TEMP ? join(base.RUNNER_TEMP, "hotfix-grant") : "";
  return f && existsSync(f) ? readFileSync(f, "utf8").trim() : "";
}

// Only what a build needs. Locally this also keeps the Mac's own env out of the agent.
export function agentEnv(base: NodeJS.ProcessEnv = process.env, grant = readGrant(base)) {
  const keep = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "RUNNER_TEMP",
    "CI",
    "PLAYWRIGHT_BROWSERS_PATH",
    "ANTHROPIC_BASE_URL",
  ];
  const env: Record<string, string> = {
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const k of keep) if (base[k]) env[k] = base[k] as string;
  // In Actions the agent talks to the Worker's Anthropic proxy with this ticket's grant;
  // the real key never reaches this VM. Locally it uses the logged-in claude CLI instead.
  if (base.ANTHROPIC_BASE_URL && grant) {
    env.ANTHROPIC_API_KEY = grant;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  }
  // FIREBASE_DEV_WEB_CONFIG holds dotenv lines (or JSON) of public NEXT_PUBLIC_* web config.
  const cfg = base.FIREBASE_DEV_WEB_CONFIG;
  if (cfg) {
    const pairs: [string, string][] = cfg.trim().startsWith("{")
      ? Object.entries(JSON.parse(cfg) as Record<string, string>)
      : cfg.split("\n").flatMap((l) => {
          const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/);
          return m ? [[m[1], m[2]] as [string, string]] : [];
        });
    for (const [k, v] of pairs) if (k.startsWith("NEXT_PUBLIC_")) env[k] = v;
  }
  return env;
}

export type AgentRun = { ok: boolean; cost: number; turns: number; error: string | null };

export async function runAgent(o: {
  prompt: string;
  cwd: string;
  reportDir: string;
  budgetUsd: number;
  transcript: string;
  maxTurns?: number;
  timeoutMs?: number;
}): Promise<AgentRun> {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--model",
    process.env.HOTFIX_AGENT_MODEL ?? "claude-opus-5-5",
    "--max-turns",
    String(o.maxTurns ?? 80),
    "--max-budget-usd",
    String(o.budgetUsd),
    "--allowedTools",
    ...ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    o.reportDir,
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--no-session-persistence",
  ];
  let raw: string;
  try {
    raw = await runClaude(args, o.prompt, {
      cwd: o.cwd,
      timeoutMs: o.timeoutMs ?? 40 * 60_000,
      env: agentEnv(),
    });
  } catch (e) {
    return {
      ok: false,
      cost: 0,
      turns: 0,
      error: e instanceof Error ? e.message.slice(0, 200) : "agent failed",
    };
  }
  // The transcript stays in a file that is never uploaded or printed.
  writeFileSync(o.transcript, raw);
  const r = JSON.parse(raw) as {
    is_error?: boolean;
    subtype?: string;
    total_cost_usd?: number;
    num_turns?: number;
  };
  return {
    ok: !r.is_error && r.subtype === "success",
    cost: r.total_cost_usd ?? 0,
    turns: r.num_turns ?? 0,
    error: r.is_error || r.subtype !== "success" ? (r.subtype ?? "agent error") : null,
  };
}

export const transcriptPath = (dir: string) =>
  join(process.env.RUNNER_TEMP ?? dir, "agent-transcript.json");
