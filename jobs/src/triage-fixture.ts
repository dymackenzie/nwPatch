import { existsSync } from "node:fs";
import { getTarget } from "@nwplus/hotfix-targets/load";
import { readJson, writeJson } from "./lib.ts";
import { type OpenTicket, type Report, triage } from "./triage.ts";

// Triage over the anonymised HackCamp QA sample, in thread order, with tickets piling up as
// they would in Slack. Prints each message next to the rough hand labels.
type Msg = {
  ts: string;
  author: string;
  lead: boolean;
  text: string;
  files: { name: string; mimetype: string }[];
  expected: { label: string; items: { kind: string; section: string }[] };
};

const path = process.argv[2] ?? "fixtures/local/hackcamp-qa-sample.json";
if (!existsSync(path)) throw new Error(`copy the fixture to ${path} first (it stays out of git)`);
const sample = readJson<{ qa_post: string; messages: Msg[] }>(path);

const target = { ...getTarget("nwhacks-2027"), id: "hackcamp-2026", name: "HackCamp 2026" };
target.areas = target.areas.map((a) => ({ ...a, sections: [] }));

const open: OpenTicket[] = [];
const results = [];
let cost = 0;
let n = 0;

for (const [i, m] of sample.messages.entries()) {
  const context = [
    { author: "qa-lead", text: sample.qa_post },
    ...sample.messages
      .slice(Math.max(0, i - 10), i)
      .map((p) => ({ author: p.author, text: p.text })),
  ].slice(-10);
  const report: Report = {
    id: m.ts,
    text: m.text,
    author: m.author,
    is_lead: m.lead,
    files: m.files.map((f) => ({ name: f.name, mimetype: f.mimetype })),
    context,
  };
  const r = await triage(target, report, open);
  cost += r.cost;
  const tickets = r.items.filter((x) => x.kind !== "duplicate" && x.kind !== "not_site");
  for (const t of tickets) {
    open.push({
      id: `t${++n}`,
      kind: t.kind,
      state: "triaged",
      section: t.section,
      summary: t.summary,
    });
  }
  for (const a of r.actions) {
    const t = open.find((x) => x.id === a.ticket);
    if (t) t.state = a.action === "close" ? "closed" : "claimed";
  }
  results.push({
    i: i + 1,
    author: m.author,
    text: m.text.slice(0, 80),
    expected: m.expected,
    got: r,
  });
  const got =
    r.items
      .map((x) => `${x.kind}:${x.sections.join("+")}${x.viewport ? `@${x.viewport}` : ""}`)
      .join(", ") || "-";
  const want = m.expected.items.map((x) => `${x.kind}:${x.section}`).join(", ") || "-";
  console.log(
    `${String(i + 1).padStart(2)} ${m.expected.label.padEnd(15)} want ${want}\n   got  ${got}${r.actions.length ? ` actions ${JSON.stringify(r.actions)}` : ""}${r.status_question ? " (status question)" : ""}`,
  );
}

writeJson("fixtures/local/triage-results.json", results);
console.log(
  `\ncost $${cost.toFixed(3)}, ${n} tickets. Full output: fixtures/local/triage-results.json`,
);
