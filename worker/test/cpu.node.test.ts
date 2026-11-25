import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { D1Store } from "../src/store.ts";
import {
  api,
  event,
  HOTFIX,
  interaction,
  LEAD,
  MEMBER,
  makeDeps,
  QA,
  slackRequest,
} from "./helpers.ts";

// Just enough of D1 on node:sqlite to run D1Store; sqlite here is in-process, so this
// overcounts the CPU the real Worker spends (D1 runs elsewhere).
function d1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(import.meta.dirname, "../migrations/0001_init.sql"), "utf8"));
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => statement(sql, a),
    first: async () => (db.prepare(sql).get(...(args as never[])) as unknown) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    run: async () => ({
      meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) },
    }),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: { run(): Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
}

async function cpuMs(fn: () => Promise<unknown>) {
  await fn(); // warm up the JIT and caches once, like a warm isolate
  const runs = 20;
  const start = process.cpuUsage();
  for (let i = 0; i < runs; i++) await fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000 / runs;
}

describe("CPU per request", () => {
  it("stays well under the 10 ms Workers Free limit for every handler", async () => {
    const store = new D1Store(d1());
    await store.addQaThread({
      channel: QA,
      ts: "100.000",
      target: "nwhacks-2027",
      registered_by: LEAD,
    });
    for (let i = 0; i < 40; i++) {
      await store.createTicket({
        message_id: `m${i}`,
        target: "nwhacks-2027",
        kind: "site-bug",
        state: "pr_open",
        summary: `ticket ${i}`,
        section: "faq",
      });
    }
    const { deps, settle } = makeDeps(store);
    const app = createApp(deps);
    let n = 0;

    const handlers: Record<string, () => Promise<unknown>> = {
      event: async () => {
        n++;
        await app.fetch(
          await slackRequest(
            "/slack/events",
            event({
              type: "message",
              channel: QA,
              ts: `${200 + n}.000`,
              thread_ts: "100.000",
              user: MEMBER,
              text: "the faq tanks overlap at 393 wide ".repeat(20),
            }),
          ),
        );
        await settle();
      },
      reaction: async () => {
        await app.fetch(
          await slackRequest(
            "/slack/events",
            event({
              type: "reaction_added",
              user: LEAD,
              reaction: "eyes",
              item: { type: "message", channel: QA, ts: "201.000" },
            }),
          ),
        );
        await settle();
      },
      shortcut: async () => {
        await app.fetch(
          await slackRequest(
            "/slack/interactions",
            interaction({
              type: "message_action",
              callback_id: "track_qa_thread",
              user: { id: LEAD },
              channel: { id: QA },
              message: { ts: "100.000" },
            }),
          ),
        );
        await settle();
      },
      command: async () =>
        app.fetch(
          await slackRequest(
            "/slack/commands",
            new URLSearchParams({ text: "status", user_id: LEAD, channel_id: HOTFIX }).toString(),
          ),
        ),
      api: async () => app.fetch(api("/tickets?target=nwhacks-2027&open=1")),
    };

    for (const [name, fn] of Object.entries(handlers)) {
      const ms = await cpuMs(fn);
      console.log(`${name}: ${ms.toFixed(2)} ms CPU`);
      expect(ms, name).toBeLessThan(5);
    }
  });
});
