import { execFileSync } from "node:child_process";
import { matchesGlob } from "node:path";
import type { Area } from "@nwplus/hotfix-targets";

export type Change = { path: string; added: number; deleted: number };
export type GateResult = {
  ok: boolean;
  reasons: string[];
  files: number;
  lines: number;
  changes: Change[];
};

export function gate(changes: Change[], area: Pick<Area, "paths" | "max_diff">): GateResult {
  const reasons: string[] = [];
  if (!changes.length) reasons.push("the agent changed nothing");
  for (const c of changes) {
    if (!area.paths.some((p) => matchesGlob(c.path, p)))
      reasons.push(`${c.path} is outside ${area.paths.join(", ")}`);
  }
  const lines = changes.reduce((n, c) => n + c.added + c.deleted, 0);
  if (changes.length > area.max_diff.files)
    reasons.push(`${changes.length} files changed, the limit is ${area.max_diff.files}`);
  if (lines > area.max_diff.lines)
    reasons.push(`${lines} lines changed, the limit is ${area.max_diff.lines}`);
  return { ok: reasons.length === 0, reasons, files: changes.length, lines, changes };
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

// Working tree against the base, untracked files included (intent-to-add makes them show in diff).
export function changesSince(cwd: string, base: string): Change[] {
  git(cwd, ["add", "--intent-to-add", "--all"]);
  return git(cwd, ["diff", "--numstat", "--no-renames", base])
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [a, d, ...p] = line.split("\t");
      // Binary files show "-"; count them as files, not lines.
      return {
        path: p.join("\t"),
        added: a === "-" ? 0 : Number(a),
        deleted: d === "-" ? 0 : Number(d),
      };
    });
}

export function diffSince(cwd: string, base: string) {
  git(cwd, ["add", "--intent-to-add", "--all"]);
  return git(cwd, ["diff", "--no-renames", base]);
}

// The area's checks (lint, tests) run here too, so a pass doesn't rest on the agent's word.
export function runChecks(cwd: string, checks: string[]) {
  const failed: string[] = [];
  for (const c of checks) {
    try {
      execFileSync("sh", ["-c", c], { cwd, stdio: "pipe", timeout: 15 * 60_000 });
    } catch {
      failed.push(c);
    }
  }
  return failed;
}
