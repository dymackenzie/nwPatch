import type { Target } from "@nwplus/hotfix-targets";
import type { Deps } from "../src/app.ts";
import type { Slack } from "../src/slack.ts";
import type { Store } from "../src/store.ts";
import shipped from "../src/targets.gen.json";

export const LEAD = "U0LEAD0001";
export const MEMBER = "U0MEMBER01";
export const GUEST = "U0GUEST001";
export const HOTFIX = "C0HOTFIX01";
export const QA = "C0GENERAL1";

export const target: Target = {
  ...(shipped[0] as Target),
  slack: { channels: [HOTFIX], leads: [LEAD] },
};

export type Call = { method: string; args: Record<string, unknown> };

export function fakeSlack(opts: { slowMs?: number } = {}) {
  const calls: Call[] = [];
  const slack: Slack = {
    async call(method, args) {
      calls.push({ method, args });
      if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
      if (method === "users.info") {
        const id = args.user as string;
        return { user: { id, is_restricted: id === GUEST } } as never;
      }
      return { ok: true, ts: "1790000000.000100" } as never;
    },
  };
  return { slack, calls };
}

export function makeDeps(store: Store, opts: { slowMs?: number } = {}) {
  const { slack, calls } = fakeSlack(opts);
  const dispatched: { type: string; payload: Record<string, unknown> }[] = [];
  const pending: Promise<unknown>[] = [];
  const deps: Deps = {
    store,
    slack,
    dispatch: async (type, payload) => {
      dispatched.push({ type, payload });
    },
    targets: [target],
    secrets: { slackSigning: "test-signing", api: "test-api", githubWebhook: "test-gh" },
    defer: (p) => pending.push(p),
    fetcher: async () => new Response("ok"),
  };
  return { deps, calls, dispatched, settle: () => Promise.all(pending) };
}

const enc = new TextEncoder();
async function hex(secret: string, data: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function slackRequest(path: string, body: string, secret = "test-signing") {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request(`https://bot.test${path}`, {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await hex(secret, `v0:${ts}:${body}`)}`,
    },
    body,
  });
}

export async function githubRequest(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  return new Request("https://bot.test/github/webhooks", {
    method: "POST",
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await hex("test-gh", body)}`,
    },
    body,
  });
}

export const api = (path: string, init: RequestInit = {}, token = "test-api") =>
  new Request(`https://bot.test/api${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });

export const event = (e: Record<string, unknown>) =>
  JSON.stringify({ type: "event_callback", team_id: "T0NWPLUS", event: e });
export const interaction = (p: Record<string, unknown>) =>
  `payload=${encodeURIComponent(JSON.stringify(p))}`;
