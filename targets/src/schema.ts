import { z } from "zod";

export const KINDS = [
  "site-bug",
  "design",
  "content",
  "opinion",
  "small-change",
  "question",
] as const;
export const PHASES = ["prelaunch", "live", "frozen"] as const;

// Placeholders like CHANNEL_ID_TBD are fine until setup fills them in.
const tbd = (pattern: RegExp) => z.string().regex(new RegExp(`^(?:${pattern.source}|[A-Z_]*TBD)$`));
const slackId = tbd(/[CGUW][A-Z0-9]{6,}/);

const area = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  paths: z.array(z.string().min(1)).min(1),
  // Section ids as the DOM names them (#faq), so triage, frames and screenshots agree.
  sections: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
  // Repo facts the agent should know, added to its prompt (the repo's own CLAUDE.md still loads).
  notes: z.string().default(""),
  risk: z.enum(["auto", "ask", "never"]),
  kinds: z.array(z.enum(KINDS)).min(1),
  urls: z.strictObject({ staging: z.url(), prod: z.url() }),
  preview: z.enum(["firebase-pr-comment"]),
  deployed_screenshots: z.enum(["never", "live-check-only", "preview-and-live"]),
  verify: z.enum(["screenshots"]),
  deploy_workflow: z.string().optional(),
  build: z.strictObject({
    install: z.string(),
    build: z.string(),
    out: z.string(),
    checks: z.array(z.string()).default([]),
    env: z.string().optional(),
  }),
  max_diff: z.strictObject({ files: z.int().positive(), lines: z.int().positive() }),
  content: z
    .strictObject({
      cms: z.string(),
      code_fallbacks: z.array(z.string()).default([]),
      owner: slackId,
    })
    .optional(),
  design: z
    .strictObject({
      frame_pack: z.strictObject({
        slack_thread: tbd(/\d+\.\d+/),
        labels: z.record(z.string(), z.string()).default({}),
      }),
      figma: z
        .strictObject({
          file: z.string(),
          page: z.string(),
          token_expires: z.union([z.iso.date(), z.literal("TBD")]),
        })
        .optional(),
    })
    .optional(),
});

export const targetSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  repo: z.string().regex(/^[\w-]+\/[\w.-]+$/),
  runner: z.enum(["actions-public"]),
  branches: z.strictObject({ staging: z.string(), prod: z.string() }),
  phase: z.enum(PHASES),
  slack: z.strictObject({ channels: z.array(slackId).min(1), leads: z.array(slackId) }),
  budgets: z.strictObject({
    per_job_usd: z.number().positive(),
    per_day_usd: z.number().positive(),
  }),
  areas: z.array(area).min(1),
});

export type Target = z.infer<typeof targetSchema>;
export type Area = Target["areas"][number];
export type Kind = (typeof KINDS)[number];

export function parseTargets(raw: unknown[]): Target[] {
  const targets = raw.map((r) => targetSchema.parse(r));
  const seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t.id)) throw new Error(`duplicate target id ${t.id}`);
    seen.add(t.id);
    const areas = new Set(t.areas.map((a) => a.id));
    if (areas.size !== t.areas.length) throw new Error(`${t.id}: duplicate area ids`);
  }
  const channels = targets.flatMap((t) => t.slack.channels.filter((c) => !c.endsWith("TBD")));
  if (new Set(channels).size !== channels.length)
    throw new Error("a channel belongs to two targets");
  return targets;
}
