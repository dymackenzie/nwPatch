import { writeFileSync } from "node:fs";
import { loadTargets } from "./load.ts";

// The Worker can't read YAML at runtime, so wrangler's build step bundles this instead.
const out =
  process.argv[2] ?? new URL("../../worker/src/targets.gen.json", import.meta.url).pathname;
writeFileSync(out, JSON.stringify(loadTargets()));
