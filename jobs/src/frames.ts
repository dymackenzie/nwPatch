import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Area, Target } from "@nwplus/hotfix-targets";
import { siteUrl } from "@nwplus/hotfix-targets/helpers";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { PNG } from "pngjs";
import { bandRows, crop, readPng, writePng } from "./frame.ts";
import { api, readJson, slack, slackDownload, slackUpload, slug, writeJson } from "./lib.ts";
import { measure } from "./shot.ts";

export type PackFile = {
  name: string;
  created: number;
  width: number;
  height: number;
  path?: string;
  url?: string;
};

const STATE_WORDS = /hover|expanded|open|state|active|pressed|selected|clicked/i;

// desktop-page, phone-page, or a state like navbar-hover-desktop. Club handoff pages hold one
// tall frame per device; state frames are small and named after what they show.
export function labelFor(name: string, width: number, height: number) {
  const device = width <= 600 ? "phone" : "desktop";
  const base = name.replace(/\.png$/i, "");
  if (height >= 2.5 * width && !STATE_WORDS.test(base)) return `${device}-page`;
  const words = slug(base.replace(/\b(desktop|mobile|phone|iphone[\s\d-]*|web)\b/gi, ""), 40);
  return `${words}-${device}`;
}

export function indexPack(files: PackFile[], overrides: Record<string, string> = {}) {
  const pack = new Map<string, PackFile>();
  for (const f of [...files].sort((a, b) => a.created - b.created)) {
    pack.set(overrides[f.name] ?? labelFor(f.name, f.width, f.height), f);
  }
  return pack;
}

// Which frame answers a report: a state frame for hover or expanded reports, else the page.
export function pickFrame(
  pack: Map<string, PackFile>,
  section: string,
  device: string,
  state?: string | null,
) {
  const d = device === "phone" ? "phone" : "desktop";
  if (state) {
    const s = slug(state);
    for (const [label, f] of pack) {
      if (label.endsWith(`-${d}`) && label.includes(slug(section)) && label.includes(s)) {
        return { label, file: f, page: false };
      }
    }
  }
  // A frame exported for just this section (named after it) beats cropping the page.
  const own = pack.get(`${slug(section)}-${d}`);
  if (own) return { label: `${slug(section)}-${d}`, file: own, page: false };
  const page = pack.get(`${d}-page`);
  return page ? { label: `${d}-page`, file: page, page: true } : null;
}

export type FigmaLink = { file: string; node: string | null };

// design, file, proto and board URLs; branch URLs read from the branch; node-id 12-34 means 12:34.
export function parseFigmaLink(url: string): FigmaLink | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(
    /^\/(?:design|file|proto|board)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/,
  );
  if (!m) return null;
  const node = u.searchParams.get("node-id");
  return { file: m[2] ?? (m[1] as string), node: node ? node.replace(/-/g, ":") : null };
}

export const FIGMA_LINK = /https:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\/[^\s>|]+/g;

type FigmaState = {
  rendered_version?: string;
  checked_at?: number;
  frames?: { id: string; name: string }[];
};
export type Store = {
  get(): Promise<FigmaState | null>;
  put(s: FigmaState): Promise<void>;
};
export type Publish = (files: { name: string; data: Buffer }[], note: string) => Promise<void>;

const HOUR = 3_600_000;

// The whole pack is one nodes call and one images call. File meta is Tier 3, so change checks
// don't touch the monthly Tier 1 cap, and an unchanged file costs no Tier 1 call at all.
export async function refresh(opts: {
  token: string;
  file: string;
  page: string;
  store: Store;
  publish: Publish;
  force?: boolean;
  fetcher?: typeof fetch;
  now?: number;
}) {
  const f = opts.fetcher ?? fetch;
  const now = opts.now ?? Date.now();
  const state = (await opts.store.get()) ?? {};
  if (!opts.force && state.checked_at !== undefined && now - state.checked_at < HOUR)
    return { status: "checked-recently" as const };

  const figma = async <T>(path: string) => {
    const res = await f(`https://api.figma.com/v1${path}`, {
      headers: { "x-figma-token": opts.token },
    });
    if (!res.ok) throw new Error(res.status === 429 ? "figma rate limit" : `figma ${res.status}`);
    return (await res.json()) as T;
  };

  try {
    const meta = await figma<{ file: { version: string } }>(`/files/${opts.file}/meta`);
    if (!opts.force && meta.file.version === state.rendered_version) {
      await opts.store.put({ ...state, checked_at: now });
      return { status: "unchanged" as const };
    }
    const page = opts.page.replace(/-/g, ":");
    const nodes = await figma<{
      nodes: Record<
        string,
        { document: { children?: { id: string; name: string; type: string }[] } }
      >;
    }>(`/files/${opts.file}/nodes?ids=${encodeURIComponent(page)}&depth=1`);
    const frames = (nodes.nodes[page]?.document.children ?? [])
      .filter((c) => ["FRAME", "COMPONENT", "SECTION"].includes(c.type))
      .map(({ id, name }) => ({ id, name }));
    if (!frames.length) throw new Error("no frames on that page");
    const images = await figma<{ images: Record<string, string | null> }>(
      `/images/${opts.file}?ids=${encodeURIComponent(frames.map((x) => x.id).join(","))}&format=png&scale=1`,
    );
    const files: { name: string; data: Buffer }[] = [];
    for (const fr of frames) {
      const url = images.images[fr.id];
      if (!url) continue;
      const res = await f(url);
      if (res.ok)
        files.push({ name: `${fr.name}.png`, data: Buffer.from(await res.arrayBuffer()) });
    }
    if (!files.length) throw new Error("figma rendered nothing");
    const before = new Set((state.frames ?? []).map((x) => x.name));
    const added = frames.filter((x) => !before.has(x.name)).map((x) => x.name);
    const note = `Refreshed ${files.length} frames from Figma${added.length && state.frames ? `, new: ${added.join(", ")}` : ""}.`;
    await opts.publish(files, note);
    await opts.store.put({ rendered_version: meta.file.version, checked_at: now, frames });
    return { status: "rendered" as const, count: files.length };
  } catch (e) {
    // Keep the last pack; the caller says it may be stale and asks a designer for a PNG.
    return { status: "stale" as const, error: e instanceof Error ? e.message : String(e) };
  }
}

type SlackFile = {
  name: string;
  created: number;
  original_w?: number;
  original_h?: number;
  url_private_download?: string;
  mimetype?: string;
};

// The pack lives in one pinned Slack thread; the newest file with a name wins.
export async function slackPack(channel: string, thread: string): Promise<PackFile[]> {
  const res = await slack<{ messages: { files?: SlackFile[] }[] }>("conversations.replies", {
    channel,
    ts: thread,
    limit: 1000,
  });
  return res.messages.flatMap((m) =>
    (m.files ?? [])
      .filter((x) => x.mimetype === "image/png" && x.original_w && x.original_h)
      .map((x) => ({
        name: x.name,
        created: x.created,
        width: x.original_w as number,
        height: x.original_h as number,
        url: x.url_private_download,
      })),
  );
}

export function dirPack(dir: string): PackFile[] {
  return readdirSync(dir)
    .filter((n) => n.toLowerCase().endsWith(".png"))
    .map((n) => {
      const path = join(dir, n);
      const p = readPng(path);
      return { name: n, created: statSync(path).mtimeMs, width: p.width, height: p.height, path };
    });
}

export async function fetchFrame(f: PackFile, out: string) {
  if (f.path) writeFileSync(out, PNG.sync.write(readPng(f.path)));
  else if (f.url) writeFileSync(out, await slackDownload(f.url));
  return out;
}

export function packConfig(target: Target, area: Area) {
  const design = area.design;
  const channel = target.slack.channels[0];
  const thread = design?.frame_pack.slack_thread;
  const ready = !!(channel && thread && !channel.endsWith("TBD") && !thread.endsWith("TBD"));
  return {
    ready,
    channel: channel ?? "",
    thread: thread ?? "",
    labels: design?.frame_pack.labels ?? {},
    figma: design?.figma,
  };
}

// Bring the pack up to date when it can (token set, file changed), then load it.
export async function loadPack(
  target: Target,
  area: Area,
  opts: { force?: boolean; dir?: string } = {},
) {
  if (opts.dir)
    return { pack: indexPack(dirPack(opts.dir), area.design?.frame_pack.labels), stale: null };
  const cfg = packConfig(target, area);
  if (!cfg.ready) return { pack: new Map<string, PackFile>(), stale: null };
  let stale: string | null = null;
  const token = process.env.FIGMA_TOKEN;
  if (token && cfg.figma && !cfg.figma.file.endsWith("TBD")) {
    const key = `figma:${target.id}:${area.id}`;
    const r = await refresh({
      token,
      file: cfg.figma.file,
      page: cfg.figma.page,
      force: opts.force,
      store: {
        get: () => api<FigmaState>(`/settings/${key}`),
        put: (s) => api(`/settings/${key}`, { method: "PUT", body: s }),
      },
      publish: async (files, note) => {
        const tmp = process.env.RUNNER_TEMP ?? "/tmp";
        const paths = files.map((x) => {
          const p = join(tmp, x.name.replace(/[/\\]/g, "-"));
          writeFileSync(p, x.data);
          return { path: p, title: x.name.replace(/\.png$/, "") };
        });
        await slackUpload(cfg.channel, cfg.thread, paths, note);
      },
    });
    if (r.status === "stale") stale = r.error;
  }
  const pack = indexPack(await slackPack(cfg.channel, cfg.thread), cfg.labels);
  const labels = Object.fromEntries(
    [...pack].map(([l, f]) => [l, { name: f.name, width: f.width, height: f.height }]),
  );
  await api(`/settings/frames:${target.id}`, {
    method: "PUT",
    body: { refreshed_at: new Date().toISOString(), labels },
  });
  return { pack, stale };
}

// The section's band of a page frame, or a state frame as is. Writes out and returns its width.
export function cutBand(
  framePath: string,
  page: boolean,
  bounds: { top?: number; bottom?: number; pageHeight: number } | null,
  out: string,
) {
  const png = readPng(framePath);
  if (!page || bounds?.top === undefined || bounds.bottom === undefined) {
    // Whole page frames are far past the 8,000 px the model accepts, so never send one uncut.
    writePng(out, png.height > 7900 ? crop(png, 0, 0, png.width, 7900) : png);
    return { width: png.width, cropped: false };
  }
  const { y, height } = bandRows(png.height, {
    top: bounds.top,
    bottom: bounds.bottom,
    pageHeight: bounds.pageHeight,
  });
  writePng(out, crop(png, 0, y, png.width, height));
  return { width: png.width, cropped: true, y, height };
}

export type Frame = { label: string; path: string; width: number };

// Pick the frame for an item and cut its section's band, measured on `siteUrl` at the frame's width.
export async function frameFor(
  pack: Map<string, PackFile>,
  item: { section: string; device: string; state?: string | null },
  siteUrl: string,
  out: string,
): Promise<{ frame: Frame | null; reason: string }> {
  const device = item.device === "phone" ? "phone" : "desktop";
  const picked = pickFrame(pack, item.section, device, item.state);
  if (!picked) return { frame: null, reason: `no ${device} frame for ${item.section}` };
  const full = await fetchFrame(picked.file, out.replace(/\.png$/, "-full.png"));
  const bounds = picked.page
    ? await measure({
        url: siteUrl,
        viewport: { width: picked.file.width, height: 900 },
        section: item.section,
      })
    : null;
  if (picked.page && !bounds?.found)
    return { frame: null, reason: `couldn't find ${item.section} on the page to crop its frame` };
  const cut = cutBand(full, picked.page, bounds, out);
  return { frame: { label: picked.label, path: out, width: cut.width }, reason: picked.label };
}

// ensure <dir>: frames for the triaged items that can use one. refresh <target> [--force]: /hotfix frames refresh.
if (import.meta.main) {
  const [cmd, arg, flag] = process.argv.slice(2);
  if (cmd === "refresh" && arg) {
    const target = getTarget(arg);
    for (const area of target.areas) {
      const { pack, stale } = await loadPack(target, area, { force: flag === "--force" });
      const cfg = packConfig(target, area);
      if (stale && cfg.ready) {
        await slack("chat.postMessage", {
          channel: cfg.channel,
          thread_ts: cfg.thread,
          text: `Couldn't refresh from Figma (${stale}), so the pack may be stale. A designer can paste the frames here as 1x PNGs.`,
        });
      }
      console.log(`${area.id}: ${pack.size} frames${stale ? `, stale: ${stale}` : ""}`);
    }
  } else if (cmd === "ensure" && arg) {
    if (!existsSync(join(arg, "items.json"))) process.exit(0);
    const report = readJson<{ target: string }>(join(arg, "report.json"));
    const target = getTarget(report.target);
    const { items } = readJson<{
      items: {
        kind: string;
        area: string | null;
        section: string;
        device: string;
        state: string | null;
      }[];
    }>(join(arg, "items.json"));
    const out: Record<number, { frame: Frame | null; reason: string; stale: string | null }> = {};
    const packs = new Map<string, Awaited<ReturnType<typeof loadPack>>>();
    for (const [n, it] of items.entries()) {
      if (it.kind !== "design" && it.kind !== "site-bug") continue;
      const area = target.areas.find((a) => a.id === it.area) ?? target.areas[0];
      if (!area) continue;
      if (!packs.has(area.id)) packs.set(area.id, await loadPack(target, area));
      const { pack, stale } = packs.get(area.id) as Awaited<ReturnType<typeof loadPack>>;
      out[n] = {
        ...(await frameFor(pack, it, siteUrl(target, area), join(arg, `frame-${n}.png`))),
        stale,
      };
    }
    writeJson(join(arg, "frames.json"), out);
  } else {
    console.error("usage: frames.ts ensure <dir> | refresh <target> [--force]");
    process.exit(1);
  }
}
