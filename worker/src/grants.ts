import type { Hono } from "hono";
import type { Deps } from "./app.ts";
import type { Grant, Ticket } from "./store.ts";

// The fix job's VM runs the agent and the target's code, so it holds no secrets at all. It trades
// its GitHub OIDC token for a grant that works for one ticket, for two hours, up to the job's
// budget: read that ticket's inputs, stream its Slack files, call Anthropic, post screenshots.

export type OidcConfig = {
  audience: string;
  repo: string;
  ref: string;
  workflow: string;
  jwksUrl?: string;
};

export type Claims = {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  repository: string;
  ref: string;
  workflow_ref: string;
  job_workflow_ref?: string;
  event_name: string;
  run_id: string;
  runner_environment?: string;
};

const ISSUER = "https://token.actions.githubusercontent.com";
const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))));
const b64urlBytes = (s: string) =>
  Uint8Array.from(
    atob(
      s
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .padEnd(Math.ceil(s.length / 4) * 4, "="),
    ),
    (c) => c.charCodeAt(0),
  );
const b64urlJson = <T>(s: string) => JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as T;

type Jwk = JsonWebKey & { kid: string };

async function jwks(d: Deps, url: string, fresh: boolean): Promise<Jwk[]> {
  const cached = JSON.parse((await d.store.getSetting("oidc_jwks")) ?? "null") as {
    at: number;
    keys: Jwk[];
  } | null;
  if (cached && !fresh && Date.now() - cached.at < 3_600_000) return cached.keys;
  const res = await (d.fetcher ?? fetch)(url);
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  const keys = ((await res.json()) as { keys: Jwk[] }).keys;
  await d.store.setSetting("oidc_jwks", JSON.stringify({ at: Date.now(), keys }));
  return keys;
}

// RS256 against GitHub's published keys, then the claims that pin it to this repo's ticket workflow on main.
export async function verifyOidc(d: Deps, jwt: string, cfg: OidcConfig, now = Date.now() / 1000) {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg: string; kid: string };
  let claims: Claims;
  try {
    header = b64urlJson(h);
    claims = b64urlJson(p);
  } catch {
    return null;
  }
  if (header.alg !== "RS256") return null;
  const url = cfg.jwksUrl ?? `${ISSUER}/.well-known/jwks`;
  let jwk = (await jwks(d, url, false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await jwks(d, url, true)).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlBytes(sig),
    enc.encode(`${h}.${p}`),
  );
  if (!ok) return null;

  const workflow = `${cfg.repo}/.github/workflows/${cfg.workflow}@${cfg.ref}`;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const checks = [
    claims.iss === ISSUER,
    aud.includes(cfg.audience),
    claims.exp > now,
    (claims.nbf ?? 0) <= now + 60,
    claims.repository === cfg.repo,
    claims.ref === cfg.ref,
    claims.workflow_ref === workflow,
    (claims.job_workflow_ref ?? workflow) === workflow,
    ["repository_dispatch", "workflow_dispatch"].includes(claims.event_name),
    !!claims.run_id,
    (claims.runner_environment ?? "github-hosted") === "github-hosted",
  ];
  return checks.every(Boolean) ? claims : null;
}

// $ per million tokens, priced as the agent's model (Opus 5.5) so the cap errs on the safe side.
const PRICE = { input: 4, output: 20, cacheWrite: 8, cacheRead: 0.2 };
type Usage = { input: number; output: number; cacheWrite: number; cacheRead: number };
const FIELDS: [keyof Usage, RegExp][] = [
  ["input", /"input_tokens":\s*(\d+)/g],
  ["output", /"output_tokens":\s*(\d+)/g],
  ["cacheWrite", /"cache_creation_input_tokens":\s*(\d+)/g],
  ["cacheRead", /"cache_read_input_tokens":\s*(\d+)/g],
];
export const usageCost = (u: Usage) =>
  (u.input * PRICE.input +
    u.output * PRICE.output +
    u.cacheWrite * PRICE.cacheWrite +
    u.cacheRead * PRICE.cacheRead) /
  1e6;

// Passes the bytes through untouched and reads the usage numbers on the way (streamed or not).
// Within one response the counts only grow, so the largest seen is the total.
export function meter(done: (u: Usage) => void) {
  const dec = new TextDecoder();
  const u: Usage = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  let tail = "";
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      ctl.enqueue(chunk);
      const text = tail + dec.decode(chunk, { stream: true });
      for (const [k, re] of FIELDS) {
        for (const m of text.matchAll(re)) u[k] = Math.max(u[k], Number(m[1]));
      }
      tail = text.slice(-200);
    },
    flush() {
      done(u);
    },
    // A dropped stream still counts what came through.
    cancel() {
      done(u);
    },
  });
}

const ANTHROPIC_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
const FORWARD = ["content-type", "anthropic-version", "anthropic-beta", "accept"];

export function grantRoutes(app: Hono, d: Deps, fetcher: typeof fetch) {
  const lookup = async (token: string | undefined): Promise<{ g: Grant; t: Ticket } | null> => {
    if (!token || !/^[0-9a-f]{48}$/.test(token)) return null;
    const g = await d.store.getGrant(await sha256(token));
    if (!g || g.expires < Date.now()) return null;
    const t = await d.store.getTicket(g.ticket);
    // A grant dies with its run's claim on the ticket (a Retry re-prepares and re-binds).
    return t && t.run_id === g.run_id ? { g, t } : null;
  };
  const bearer = (h: string | undefined) => h?.match(/^Bearer (\S+)$/)?.[1];

  app.post("/oidc/exchange", async (c) => {
    const jwt = bearer(c.req.header("authorization"));
    const claims = jwt ? await verifyOidc(d, jwt, d.oidc) : null;
    if (!claims) return c.text("unauthorized", 401);
    const { ticket_id } = await c.req.json<{ ticket_id?: string }>();
    const t = ticket_id ? await d.store.getTicket(ticket_id) : null;
    if (t?.state !== "running" || !t.inputs) return c.text("ticket isn't prepared", 409);
    if (!(await d.store.bindRun(String(claims.run_id), t.id)))
      return c.text("this run or ticket is taken", 409);
    const target = d.targets.find((x) => x.id === t.target);
    const token = hex(crypto.getRandomValues(new Uint8Array(24)));
    const grant: Grant = {
      hash: await sha256(token),
      ticket: t.id,
      run_id: String(claims.run_id),
      expires: Date.now() + 2 * 3_600_000,
      cap: target?.budgets.per_job_usd ?? 3,
      spent: 0,
      uploads_left: 12,
    };
    await d.store.createGrant(grant);
    return c.json({ token, expires: grant.expires, cap: grant.cap });
  });

  app.get("/grant/inputs", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    return c.json({ inputs: JSON.parse(x.t.inputs ?? "{}"), spent: x.g.spent, cap: x.g.cap });
  });

  // Only files the prepare job listed, only from Slack, fetched with the bot token the VM never sees.
  app.get("/grant/files/:n", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x) return c.text("unauthorized", 401);
    const files =
      (JSON.parse(x.t.inputs ?? "{}") as { files?: { url?: string; source?: string }[] }).files ??
      [];
    const f = files[Number(c.req.param("n"))];
    if (f?.source !== "slack" || !f.url?.startsWith("https://files.slack.com/"))
      return c.notFound();
    const res = await fetcher(f.url, {
      headers: { authorization: `Bearer ${d.secrets.slackToken}` },
    });
    if (!res.ok) return c.text("slack file", 502);
    return new Response(res.body, {
      headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" },
    });
  });

  app.post("/grant/upload/file", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x?.t.channel || !x.t.thread_ts) return c.text("unauthorized", 401);
    const length = Number(c.req.header("content-length"));
    if (!length || length > 8_000_000 || c.req.header("content-type") !== "image/png") {
      return c.text("one PNG up to 8 MB", 400);
    }
    if (!(await d.store.useUpload(x.g.hash))) return c.text("no uploads left", 429);
    const name = (c.req.query("name") ?? "shot.png").replace(/[^\w.-]/g, "_").slice(0, 60);
    const { upload_url, file_id } = await d.slack.call<{ upload_url: string; file_id: string }>(
      "files.getUploadURLExternal",
      { filename: name, length: String(length) },
    );
    // Streamed straight through, so the Worker spends no CPU on the bytes.
    const res = await fetcher(upload_url, {
      method: "POST",
      body: c.req.raw.body,
      headers: { "content-length": String(length) },
    });
    return res.ok ? c.json({ file_id }) : c.text("upload failed", 502);
  });

  app.post("/grant/upload/complete", async (c) => {
    const x = await lookup(bearer(c.req.header("authorization")));
    if (!x?.t.channel || !x.t.thread_ts) return c.text("unauthorized", 401);
    const b = await c.req.json<{ files?: { id: string; title: string }[]; comment?: string }>();
    const files = (b.files ?? []).filter((f) => /^F[A-Z0-9]{6,}$/.test(f.id)).slice(0, 6);
    if (!files.length) return c.text("no files", 400);
    await d.slack.call("files.completeUploadExternal", {
      files: files.map((f) => ({ id: f.id, title: plain(f.title).slice(0, 80) })),
      channel_id: x.t.channel,
      thread_ts: x.t.thread_ts,
      initial_comment: plain(b.comment ?? "").slice(0, 300),
    });
    return c.body(null, 204);
  });

  // ANTHROPIC_BASE_URL for the agent. The real key stays here; spend is metered per grant.
  app.post("/anthropic/*", async (c) => {
    const path = new URL(c.req.url).pathname.replace(/^\/anthropic/, "");
    if (!ANTHROPIC_PATHS.has(path)) return c.notFound();
    const x = await lookup(c.req.header("x-api-key") ?? bearer(c.req.header("authorization")));
    const error = (status: 401 | 403, message: string) =>
      c.json(
        {
          type: "error",
          error: { type: status === 401 ? "authentication_error" : "permission_error", message },
        },
        status,
      );
    if (!x) return error(401, "no valid hotfix grant");
    if (x.g.spent >= x.g.cap) return error(403, `this job's budget ($${x.g.cap}) is used up`);

    const headers: Record<string, string> = { "x-api-key": d.secrets.anthropic };
    for (const h of FORWARD) {
      const v = c.req.header(h);
      if (v) headers[h] = v;
    }
    const upstream = await fetcher(`https://api.anthropic.com${path}${new URL(c.req.url).search}`, {
      method: "POST",
      headers,
      body: c.req.raw.body,
    });
    const out = new Headers();
    for (const h of ["content-type", "request-id", "retry-after"]) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    if (!upstream.body || path !== "/v1/messages")
      return new Response(upstream.body, { status: upstream.status, headers: out });
    let settle: (u: Usage) => void = () => {};
    const usage = new Promise<Usage>((r) => {
      settle = r;
    });
    d.defer(
      usage.then(async (u) => {
        const cost = usageCost(u);
        if (cost <= 0) return;
        await d.store.spendGrant(x.g.hash, cost);
        await d.store.addCost(x.t.id, x.t.target, cost);
      }),
    );
    return new Response(upstream.body.pipeThrough(meter(settle)), {
      status: upstream.status,
      headers: out,
    });
  });
}

// Text from the agent's VM never pings anyone.
export const plain = (s: string) =>
  s.replace(/<[!@#][^>]*>/g, "").replace(/@(channel|here|everyone)\b/g, "$1");
