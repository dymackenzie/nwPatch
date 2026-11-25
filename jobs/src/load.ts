import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { api, slack, slackDownload, writeJson } from "./lib.ts";
import type { Report } from "./triage.ts";

type SlackFile = {
  id: string;
  name?: string;
  mimetype?: string;
  original_w?: number;
  original_h?: number;
  size?: number;
  url_private_download?: string;
};
type SlackMsg = { ts: string; user?: string; bot_id?: string; text?: string; files?: SlackFile[] };
export type Loaded = Report & {
  message_id: string;
  channel: string;
  ts: string;
  thread_ts: string | null;
  user: string;
  target: string;
};

const MAX_IMAGES = 6;
const MAX_BYTES = 20 * 1024 * 1024;

// People often edit within two minutes, so triage waits until the message is that old.
async function settle(ts: string, ms = 120_000) {
  const wait = Number(ts) * 1000 + ms - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function fetchThread(channel: string, parent: string) {
  const out: SlackMsg[] = [];
  let cursor: string | undefined;
  do {
    const r = await slack<{ messages: SlackMsg[]; response_metadata?: { next_cursor?: string } }>(
      "conversations.replies",
      {
        channel,
        ts: parent,
        limit: 1000,
        cursor,
      },
    );
    out.push(...r.messages);
    cursor = r.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return out;
}

// Screen recordings become a few stills, since the model reads images, not video.
function videoFrames(path: string, dir: string, prefix: string) {
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-i",
    path,
    "-vf",
    "fps=1/2,scale='min(1280,iw)':-2",
    "-frames:v",
    "4",
    join(dir, `${prefix}-%d.png`),
  ]);
  return readdirSync(dir)
    .filter((f) => f.startsWith(`${prefix}-`))
    .map((f) => join(dir, f));
}

export async function loadMessage(
  messageId: string,
  dir: string,
  opts: { wait?: boolean; download?: boolean } = {},
): Promise<Loaded | null> {
  const row = await api<{
    channel: string;
    ts: string;
    thread_ts: string | null;
    user: string;
    target: string;
  } | null>(`/messages/${encodeURIComponent(messageId)}`);
  if (!row) return null;
  if (opts.wait !== false) await settle(row.ts);
  const target = getTarget(row.target);

  // Re-read it: the stored copy is from before any edit.
  let msg: SlackMsg | undefined;
  let before: SlackMsg[] = [];
  if (row.thread_ts) {
    const thread = await fetchThread(row.channel, row.thread_ts);
    const i = thread.findIndex((m) => m.ts === row.ts);
    msg = thread[i];
    before = thread.slice(Math.max(0, i - 10), Math.max(0, i));
  } else {
    const r = await slack<{ messages: SlackMsg[] }>("conversations.history", {
      channel: row.channel,
      latest: row.ts,
      inclusive: true,
      limit: 1,
    });
    msg = r.messages.find((m) => m.ts === row.ts);
  }
  if (!msg) return null;

  // Names stay in Slack; the model sees roles.
  const names = new Map<string, string>();
  const who = (u?: string, bot?: string) => {
    if (bot || !u) return "the bot";
    if (!names.has(u))
      names.set(u, `${target.slack.leads.includes(u) ? "lead" : "member"}-${names.size + 1}`);
    return names.get(u) as string;
  };

  mkdirSync(join(dir, "images"), { recursive: true });
  const files: Report["files"] = [];
  for (const [i, f] of (msg.files ?? []).entries()) {
    const url = f.url_private_download;
    if (!url || (f.size ?? 0) > MAX_BYTES || files.length >= MAX_IMAGES) {
      files.push({ name: f.name, mimetype: f.mimetype });
      continue;
    }
    if (f.mimetype?.startsWith("image/") && /png|jpe?g|gif|webp/.test(f.mimetype)) {
      const path = join(dir, "images", `${i}${extname(f.name ?? "") || ".png"}`);
      const download = opts.download !== false;
      if (download) writeFileSync(path, await slackDownload(url));
      files.push({
        path: download ? path : undefined,
        url,
        name: f.name,
        mimetype: f.mimetype,
        w: f.original_w ?? null,
        h: f.original_h ?? null,
      });
    } else if (f.mimetype?.startsWith("video/") && opts.download !== false) {
      const path = join(dir, "images", `${i}${extname(f.name ?? "") || ".mp4"}`);
      writeFileSync(path, await slackDownload(url));
      for (const still of videoFrames(path, join(dir, "images"), `${i}-still`))
        files.push({ path: still, name: `${f.name} (still)`, mimetype: "image/png" });
    } else {
      files.push({ name: f.name, mimetype: f.mimetype });
    }
  }

  const loaded: Loaded = {
    id: messageId,
    message_id: messageId,
    channel: row.channel,
    ts: row.ts,
    thread_ts: row.thread_ts,
    user: row.user,
    target: row.target,
    text: msg.text ?? "",
    author: who(row.user),
    is_lead: target.slack.leads.includes(row.user),
    files,
    context: before.map((m) => ({ author: who(m.user, m.bot_id), text: m.text ?? "" })),
  };
  writeJson(join(dir, "report.json"), loaded);
  return loaded;
}

if (import.meta.main) {
  const [messageId, dir] = process.argv.slice(2);
  if (!messageId || !dir) throw new Error("usage: load.ts <message_id> <dir>");
  const r = await loadMessage(messageId, dir);
  if (r) {
    const open = await api<
      { id: string; kind: string; state: string; section: string | null; summary: string }[]
    >(`/tickets?target=${r.target}&open=1`);
    writeJson(
      join(dir, "open.json"),
      open.map(({ id, kind, state, section, summary }) => ({ id, kind, state, section, summary })),
    );
  }
  console.log(
    r
      ? `loaded ${r.files.length} attachments, ${r.context.length} messages of context`
      : "message is gone",
  );
}
