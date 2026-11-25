import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { parseTargets, type Target } from "./schema.ts";

export const TARGETS_DIR = new URL("../", import.meta.url).pathname;

export function loadTargets(dir = TARGETS_DIR): Target[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".yaml"));
  return parseTargets(files.map((f) => parse(readFileSync(join(dir, f), "utf8"))));
}

export function getTarget(id: string, dir = TARGETS_DIR): Target {
  const t = loadTargets(dir).find((x) => x.id === id);
  if (!t) throw new Error(`no target ${id}`);
  return t;
}
