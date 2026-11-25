import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";

export type Ask = {
  system: string;
  prompt: string;
  images?: string[];
  schema: Record<string, unknown>;
  model?: "small" | "vision";
};
export type Answer<T> = { data: T; cost: number };

const MODELS = {
  small: process.env.HOTFIX_SMALL_MODEL ?? "claude-haiku-5-5",
  vision: process.env.HOTFIX_VISION_MODEL ?? "claude-sonnet-5-5",
};
// $ per million tokens, input then output.
const PRICES: Record<string, [number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-5-5": [2, 10],
  "claude-opus-5-5": [4, 20],
};
const MEDIA: Record<string, "image/png" | "image/jpeg" | "image/gif" | "image/webp"> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

// Actions has an API key; this Mac has the logged-in claude CLI instead. Same call either way.
export const ask = <T>(a: Ask): Promise<Answer<T>> =>
  process.env.ANTHROPIC_API_KEY ? viaSdk<T>(a) : viaCli<T>(a);

async function viaSdk<T>(a: Ask): Promise<Answer<T>> {
  const model = MODELS[a.model ?? "small"];
  const client = new Anthropic();
  const images = (a.images ?? []).map((p) => ({
    type: "image" as const,
    source: {
      type: "base64" as const,
      media_type: MEDIA[extname(p).toLowerCase()] ?? "image/png",
      data: readFileSync(p).toString("base64"),
    },
  }));
  const res = await client.messages.create({
    model,
    max_tokens: 16000,
    system: a.system,
    messages: [{ role: "user", content: [...images, { type: "text", text: a.prompt }] }],
    output_config: { format: { type: "json_schema", schema: a.schema } },
  });
  if (res.stop_reason === "refusal") throw new Error("model refused");
  const text = res.content.find((b) => b.type === "text");
  if (text?.type !== "text") throw new Error("model returned no text");
  const [inp, out] = PRICES[model] ?? [4, 20];
  const cost = (res.usage.input_tokens * inp + res.usage.output_tokens * out) / 1e6;
  return { data: JSON.parse(text.text) as T, cost };
}

export function runClaude(
  args: string[],
  input: string,
  opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("claude", args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? 300_000);
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      // stdout rides along: Claude Code prints its JSON result (a usage limit, say) even when it fails.
      else
        reject(
          Object.assign(new Error(`claude exited ${code}: ${err.slice(0, 300)}`), { stdout: out }),
        );
    });
    child.stdin.end(input);
  });
}

async function viaCli<T>(a: Ask): Promise<Answer<T>> {
  const images = a.images ?? [];
  const dirs = [...new Set(images.map((p) => dirname(p)))];
  const prompt = images.length
    ? `${a.prompt}\n\nImages, in order (read each one with the Read tool before answering):\n${images.map((p, i) => `${i}: ${p}`).join("\n")}`
    : a.prompt;
  const args = [
    "-p",
    "--safe-mode",
    "--no-session-persistence",
    "--model",
    MODELS[a.model ?? "small"],
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(a.schema),
    "--system-prompt",
    a.system,
    "--tools",
    images.length ? "Read" : "",
    ...(images.length ? ["--allowedTools", "Read", "--add-dir", ...dirs] : []),
  ];
  const raw = JSON.parse(await runClaude(args, prompt)) as {
    is_error: boolean;
    structured_output?: T;
    result?: string;
    total_cost_usd?: number;
  };
  if (raw.is_error || raw.structured_output === undefined) {
    throw new Error(`claude: ${raw.result?.slice(0, 200) ?? "no structured output"}`);
  }
  return { data: raw.structured_output, cost: raw.total_cost_usd ?? 0 };
}
