# @nwplus/hotfix-jobs

The work the Worker can't do: everything with images, models, builds and git. Each file is a step in `.github/workflows/`, run with plain `node` (Node 24 strips the types), and each step gets only the secrets it needs.

- `load.ts`: the message (re-read after edits), the 10 replies before it, its images and stills from screen recordings, and the target's open tickets.
- `triage.ts`: one small-model call that splits a message into items (kind, section, device, viewport, duplicates, lead actions). `viewport.ts` reads viewports from screenshot sizes and words.
- `frames.ts`: the frame pack (labels, newest per name then per label, only the bot's and designers' uploads), the Figma refresh that only `frames.yml` runs, and the band crop. `design-check.ts`: one vision call per design item, and `recheck` when a designer posts a frame in a design ticket's thread.
- `report.ts`: creates tickets, posts them, applies lead decisions, answers status questions, reacts on the source.
- `fix.ts`: `prepare` (its own job, with secrets: checks the ticket and leaves its inputs in the Worker), then for the secret-free fix job `fetch` (OIDC to grant, inputs, files, the frame's band), `agent`, `gate` and `send` (screenshots and the result go to the Worker, never a job output); `prompt.ts` builds the agent's prompt from `playbooks/`; `agent.ts` runs `claude -p`; `gate.ts` checks paths, modes, binaries, dot paths, diff and line size and copied inputs against the merge base, and runs the checks.
- `publish.ts`: the fresh-VM job that reads the result from the Worker, re-gates the patch and pushes the branch (and opens the draft PR when the target's `pr_gate` allows). `watch.ts`: previews, merges, deploys, reactions and the sync PR. `adapters.ts`: the `preview` and `runner` adapters.
- `model.ts`: the one model seam. In Actions, the Anthropic SDK with the triage key, or through workload identity federation once its four repo variables are set (a fresh GitHub OIDC token for every call). Otherwise the logged-in `claude` CLI, so the local harness needs no key.
- `shot.ts` and `frame.ts`: the screenshot and PNG tools the agent uses too.
- `local.ts`: the local harness. `triage-fixture.ts`: triage over the HackCamp sample.

Run alone:
- `pnpm local fixtures/planted-faq.json <screenshot.png> --base <branch>` runs load (from files), triage, the design check, the fix and the gate against a scratch clone, and saves everything under `screenshots/<run>/`. Flags: `--clone`, `--frames <dir>` (a local frame pack), `--max`, `--no-fix`, `--skip-build`, `--as <kind>`.
- `node jobs/src/shot.ts --serve out --viewport 393x852 --browser webkit --section faq --out faq.png`
- `node jobs/src/frame.ts` for crop, overlay, pixel, size and diff.
- `pnpm --filter @nwplus/hotfix-jobs test` for the unit tests.

Must not import: anything in `worker/`. Only `@nwplus/hotfix-targets`, the Anthropic SDK, Playwright, pngjs and zod.
