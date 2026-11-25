# Add a target

A new site or a new season is a new file in `targets/`, not new code. Copy `targets/nwhacks-2027.yaml`, change what differs, and run `pnpm --filter @nwplus/hotfix-targets test` to validate it.

## The fields

- `id`, `name`: `hackcamp-2027`, `HackCamp 2027`. The name shows in Slack and the commit author ("HackCamp hotfix bot").
- `repo`, `branches`: the repo and its staging and prod branches. Several targets can share a repo (external-templates holds every yearly site on its own branches).
- `runner`: `actions-public` is the only one built. A private repo needs `actions-private` or a self-hosted runner first, so its code never reaches public logs.
- `phase`: `prelaunch` (PRs into staging), `live` (PRs into prod, then a sync PR back into staging), `frozen` (archived; the bot replies and does nothing).
- `slack.channels`: the hotfix channel first; its top-level posts become reports and ticket posts go there. A channel can belong to one target only. QA threads are registered at runtime with the Track QA thread shortcut and can live anywhere.
- `slack.leads`: member ids who can claim, close, pause and press Fix it anyway. Include the directors.
- `budgets`: `per_job_usd` caps one agent run, `per_day_usd` stops new jobs for the day (triage keeps running, fixes wait for Fix it anyway).

Each `areas` entry is a path scope with its own rules. A site repo has one; a monorepo has one per app.

- `paths`: globs the fix may touch. The gate rejects anything else.
- `sections`: the DOM ids of the page's sections, top to bottom. Triage names sections with these, and the screenshot tool and the frame crop find them by id.
- `notes`: repo facts the agent should know that the repo's own CLAUDE.md doesn't say.
- `risk`: `auto` starts jobs by itself, `ask` waits for a lead, `never` only replies. Anything touching auth, schemas or hacker data starts at `never` or `ask`.
- `kinds`: which ticket kinds the area takes. Kinds it doesn't list go to the leads as opinions.
- `urls`, `preview`, `deployed_screenshots`, `verify`, `deploy_workflow`: where it's deployed, how to find a PR's preview (`firebase-pr-comment`), which deployed screenshots to take, how to verify (`screenshots`), and which workflow file deploys the base branch (the watcher waits for it before saying it's live).
- `build`: install, build and output folder for local repro, the checks the gate runs, and the name of the secret with the build's public env.
- `max_diff`: the gate's file and line limits.
- `content`: where CMS content lives, which repo files hold fallback copy, and who owns it (tagged on content tickets).
- `design`: the frame pack's pinned thread, label overrides, and the Figma file and FINAL FOR DEV page for automatic refreshes.

## Then

1. Add the target's hotfix channel to the Slack app (invite the bot) and its leads.
2. Install the GitHub App on the repo if it's a new one, and add the repo's preview cleanup workflow (setup step 8).
3. Deploy the Worker (`pnpm --filter @nwplus/hotfix-worker deploy`), since it bundles the targets at build time.
4. Post the season's QA thread and run Track QA thread on it.
