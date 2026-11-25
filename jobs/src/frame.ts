import { readFileSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";

export const readPng = (path: string) => PNG.sync.read(readFileSync(path));
export const writePng = (path: string, png: PNG) => writeFileSync(path, PNG.sync.write(png));

export function crop(src: PNG, x: number, y: number, w: number, h: number) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const width = Math.max(1, Math.min(src.width - x0, Math.floor(w)));
  const height = Math.max(1, Math.min(src.height - y0, Math.floor(h)));
  const out = new PNG({ width, height });
  PNG.bitblt(src, out, x0, y0, width, height, 0, 0);
  return out;
}

export function pixel(src: PNG, x: number, y: number) {
  const i = (src.width * Math.floor(y) + Math.floor(x)) << 2;
  const hex = (n: number | undefined) => (n ?? 0).toString(16).padStart(2, "0");
  return `#${hex(src.data[i])}${hex(src.data[i + 1])}${hex(src.data[i + 2])}`;
}

// The frame at `alpha` over the screenshot, top-left aligned, so offsets show as ghosting.
export function overlay(frame: PNG, shot: PNG, alpha = 0.5) {
  const out = new PNG({ width: shot.width, height: shot.height });
  shot.data.copy(out.data);
  const w = Math.min(frame.width, shot.width);
  const h = Math.min(frame.height, shot.height);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (shot.width * y + x) << 2;
      const f = (frame.width * y + x) << 2;
      for (let c = 0; c < 3; c++) {
        out.data[o + c] = Math.round(
          (frame.data[f + c] ?? 0) * alpha + (shot.data[o + c] ?? 0) * (1 - alpha),
        );
      }
    }
  }
  return out;
}

// Share of pixels (over the shared area) that differ by more than `tolerance` on any channel.
export function mismatch(a: PNG, b: PNG, tolerance = 24) {
  const w = Math.min(a.width, b.width);
  const h = Math.min(a.height, b.height);
  let bad = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (a.width * y + x) << 2;
      const j = (b.width * y + x) << 2;
      for (let c = 0; c < 3; c++) {
        if (Math.abs((a.data[i + c] ?? 0) - (b.data[j + c] ?? 0)) > tolerance) {
          bad++;
          break;
        }
      }
    }
  }
  return bad / (w * h);
}

// The section's band of a whole-page frame: design and build stack sections in the same
// order, so the build's offsets (scaled to the frame's height) find it, plus a margin.
export function bandRows(
  frameHeight: number,
  bounds: { top: number; bottom: number; pageHeight: number },
  margin = 80,
  max = 7900,
) {
  const r = frameHeight / bounds.pageHeight;
  const y0 = Math.max(0, Math.floor(bounds.top * r - margin));
  const y1 = Math.min(frameHeight, Math.ceil(bounds.bottom * r + margin), y0 + max);
  return { y: y0, height: y1 - y0 };
}

const USAGE = `node jobs/src/frame.ts crop <in.png> <x> <y> <w> <h> <out.png>
node jobs/src/frame.ts overlay <frame.png> <shot.png> <out.png> [alpha]
node jobs/src/frame.ts pixel <in.png> <x> <y>
node jobs/src/frame.ts size <in.png>
node jobs/src/frame.ts diff <a.png> <b.png>`;

if (import.meta.main) {
  const [cmd, ...a] = process.argv.slice(2);
  const n = (i: number) => Number(a[i]);
  if (cmd === "crop" && a.length === 6)
    writePng(a[5] as string, crop(readPng(a[0] as string), n(1), n(2), n(3), n(4)));
  else if (cmd === "overlay" && a.length >= 3) {
    writePng(
      a[2] as string,
      overlay(readPng(a[0] as string), readPng(a[1] as string), a[3] ? n(3) : 0.5),
    );
  } else if (cmd === "pixel" && a.length === 3)
    console.log(pixel(readPng(a[0] as string), n(1), n(2)));
  else if (cmd === "size" && a.length === 1) {
    const p = readPng(a[0] as string);
    console.log(`${p.width}x${p.height}`);
  } else if (cmd === "diff" && a.length === 2) {
    console.log(mismatch(readPng(a[0] as string), readPng(a[1] as string)).toFixed(4));
  } else {
    console.error(USAGE);
    process.exit(1);
  }
}
