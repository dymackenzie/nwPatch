# @nwplus/hotfix-worker

The bot's front door: a Cloudflare Worker on the Workers Free plan, with D1 for state. It takes Slack events, button clicks, shortcuts and `/hotfix` in HTTP mode, checks the signing secret, acks inside Slack's 3 seconds, stores the message and dispatches a job to `nwplus/hotfix-bot` with the message or ticket id only. It also serves the ticket API the jobs use, the GitHub App's webhooks, the daily digest on a cron, and everything the fix job needs, since that job holds no secrets: it trades its GitHub OIDC token (checked against GitHub's JWKS) for a one-ticket grant, then reads its inputs, streams its Slack files, calls Anthropic through a metered proxy and posts screenshots with it.

Free plan means 10 ms of CPU per request (waiting on fetch doesn't count), so it only routes: no images, no model calls. `test/cpu.node.test.ts` measures each handler; the heaviest is under 2 ms.

- `src/index.ts`: the only Workers-specific file (bindings, `waitUntil`, the cron). Everything else is a plain Hono app, so it can move to `@hono/node-server` on the platform box later.
- `src/app.ts`: routes. `/slack/events`, `/slack/interactions`, `/slack/commands`, `/github/webhooks`, and `/api/*` (bearer `HOTFIX_API_SECRET`).
- `src/grants.ts`: `/oidc/exchange` (one ticket per run, one run per ticket), `/grant/inputs`, `/grant/files/:n`, `/grant/upload/*`, and `/anthropic/v1/messages` (the agent's `ANTHROPIC_BASE_URL`; the real key stays here, spend is metered per grant against `per_job_usd`).
- `src/store.ts`: the `Store` interface and its D1 version. Postgres later means one more class, not new routes.
- `src/tickets.ts`: the ticket state machine every kind shares. `src/digest.ts`: the daily digest and the Figma token reminder.
- `migrations/`: D1 schema.

Run alone: `pnpm --filter @nwplus/hotfix-worker db:migrate:local`, then `pnpm --filter @nwplus/hotfix-worker dev` (`wrangler dev` with local D1; put the secrets in `worker/.dev.vars`). Tests: `pnpm --filter @nwplus/hotfix-worker test` runs the Workers vitest pool, then the CPU check in Node.

Must not import: anything in `jobs/`, Node built-ins, or `@nwplus/hotfix-targets` at runtime except `helpers` (no zod in the bundle). Targets arrive as `src/targets.gen.json`, built from `targets/*.yaml` by wrangler's build step.
