import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadTargets } from "./load.ts";

// The Worker can't read YAML at runtime, so wrangler's build step bundles this instead. It lands
// outside worker/src, which wrangler dev watches, so writing it doesn't trigger another build.
const out =
  process.argv[2] ?? new URL("../../worker/gen/targets.gen.json", import.meta.url).pathname;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(loadTargets()));
