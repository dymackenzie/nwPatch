# Add a target

A new site or a new season is a new file in `targets/`, not new code. Copy `targets/nwhacks-2027.yaml`, change what differs, and run `pnpm --filter @nwplus/hotfix-targets test` to validate it.

## The fields

- `id`, `name`: `hackcamp-2027`, `HackCamp 2027`. The name shows in Slack.
- `repo`, `branches`: the repo and its staging and prod branches. Several targets can share a repo (external-templates holds every yearly site on its own branches). These end up in URLs and git refs, so the schema only takes plain characters.
- `pr_gate`: `none` (the bot pushes `hotfix/*` and a lead opens the PR after reading the diff) or `environment` (the bot opens draft PRs, once the repo's PR workflows wait for a lead's approval as in `docs/target-repo-changes.md`). Start at `none`.
- `runner`: `actions-public` is the only one built. A private repo needs `actions-private` or a self-hosted runner first, so its code never reaches public logs.
- `phase`: `prelaunch` (PRs into staging), `live` (PRs into prod, then a sync PR back into staging), `frozen` (archived; the bot replies and does nothing).
- `slack.channels`: the hotfix channel first, where tickets go. Any later ones are extra intake channels, for example a dedicated #nwhacks-qa. Everything posted in a listed channel goes to the model, replies under ordinary posts included, so list only dedicated QA or hotfix channels, never a general organisers channel. A channel can belong to one target only. A QA thread in any other channel is registered at runtime with the Track QA thread shortcut.
- `slack.leads`: member ids who can claim, close, pause and press Fix it anyway. Include the directors.
- `budgets`: `per_job_usd` caps one agent run, `per_day_usd` stops new jobs for the day (triage keeps running, fixes wait for Fix it anyway).

Each `areas` entry is a path scope with its own rules. A site repo has one; a monorepo has one per app.

- `paths`: globs the fix may touch. The gate rejects anything else.
- `sections`: the DOM ids of the page's sections, top to bottom. Triage names sections with these, and the screenshot tool and the frame crop find them by id.
- `notes`: repo facts the agent should know that the repo's own CLAUDE.md doesn't say.
- `risk`: `auto` starts jobs by itself, `ask` waits for a lead, `never` is tickets only: no fix or follow-up job ever runs, its posts have Not a bug but no Fix it anyway, Retry or plan button, and those presses get "Fixes are off for this site right now." Claims, closes, triage and the design check work as usual. Anything touching auth, schemas or hacker data starts at `never` or `ask`. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no `HOTFIX_PAT` (setup step 7); triage still needs the repo's triage key.
- `kinds`: which ticket kinds the area takes. Kinds it doesn't list go to the leads as opinions.
- `urls`, `preview`, `deployed_screenshots`, `verify`, `deploy_workflow`: where it's deployed (https only), how to find a PR's preview (`adapter: firebase-pr-comment` and the Hosting `site` its channel URLs live on; only the deploy bot's own comments count), which deployed screenshots to take, how to verify (`screenshots`), and which workflow file deploys the base branch (the watcher waits for it before saying it's live).
- `build`: install, build and output folder for local repro, the checks the gate runs, and `env`, the name of the repo variable (not a secret) holding the build's public env as `KEY=value` lines.
- `max_diff`: the gate's file and line limits. `binary_paths` and `binary_max_kb`: the binary files a fix may add or change (none by default). Symlinks, submodules, mode changes and dot paths are always refused.
- `content`: where CMS content lives, which repo files hold fallback copy, and who owns it (tagged on content tickets).
- `design`: the frame pack's pinned thread, label overrides, `uploaders` (designers whose PNGs count, besides the bot), and the Figma file and FINAL FOR DEV page for automatic refreshes.

## Then

1. Add the target's hotfix channel to the Slack app (invite the bot) and its leads.
2. Install the GitHub App on the repo if it's a new one, and send the repo the changes in `docs/target-repo-changes.md` (adjusted for its workflows).
3. Commit the file and deploy the Worker (`pnpm --filter @nwplus/hotfix-worker run deploy`), since it bundles the targets when it deploys.
4. Post the season's QA thread and run Track QA thread on it.
