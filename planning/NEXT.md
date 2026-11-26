# Next steps (as of 2026-11-25, after review round 2)

Build order 1 to 4 is written. Steps 1 and 3 are tested locally. Steps 2 and 4 are unit and Worker tested but have never run against real Slack, GitHub or Cloudflare.

## Audit (2026-11-26), nothing fixed yet

Must fix before QA traffic builds:

1. Under pr_gate none, follow-up commits push straight onto a PR a lead opened, so the target's PR workflows run unread agent code with the deploy key (jobs/src/publish.ts:205). You decide: side branch with a compare link, or no follow-ups on open PRs.
2. A ticket with a PR that lands in failed (failed deploy, crashed or timed-out follow-up) loops forever after Retry: prepare returns quietly and the cron re-sends it every 30 minutes (jobs/src/fix.ts:217).
3. A triage job that fails loses the report: triaged_at is never read (worker/src/store.ts:172).
4. Replies a minute or two apart in one thread get triaged side by side and make duplicate tickets (jobs/src/load.ts:215).
5. prepare copies the old inputs into the new ones, so they double every run (jobs/src/fix.ts:327).

Should fix: fix-mode force-push can drop a person's commits; every reply on an open fix runs the agent, and an empty patch says "didn't apply"; the agent prompt doesn't fence untrusted text; the sandbox paragraph misses the patch and summary as a leak route; a refused plan press strands the ticket in queued; the watcher's browser inherits the job's secrets. Nice to have: the proxy answers 400 on a network blip; dead code (parseFigmaLink, diffSince, small-change and question kinds); duplicated price table and button builders.

## You (Mackenzie)

1. Read and rewrite README.md in your words. ZeroGPT scores the draft at 100%, and your own PR sample scores 53.9%, so no assistant rewrite will get it under 10%.
2. Setup, in order (now also `wrangler secret put ANTHROPIC_API_KEY` in the Worker, and FIREBASE_DEV_WEB_CONFIG as a repo variable, not a secret): docs/setup.md steps 1 to 10. The blockers for QA on Fri Nov 27 are: the repo and App (or the PAT fallback), the Worker and D1, the Slack app install, the Anthropic key, and the repo secrets.
3. Fill in targets/nwhacks-2027.yaml: the hotfix channel id, leads (with directors), the content owner, the frame pack thread ts, the Figma file and page, and token_expires.
4. Send docs/target-repo-changes.md to the external-templates team before QA (permissions, the hotfix-preview environment, preview cleanup, branch protection). Keep pr_gate: none until it lands.
6. New setup since round 1: two Anthropic workspaces (agent key in the Worker only), repo variables HOTFIX_APP_SLUG and FIREBASE_DEV_WEB_CONFIG, the App's Issues: read permission. docs/setup.md has the order.
5. Commit: nothing is committed yet. The commit split I'd suggest is in the session summary.

7. Optional, leads' Claude plans: for each lead who wants one, a `claude-plan-<slack id>` environment (main only), their id in PLAN_OWNERS in wrangler.toml, and their own token set by them (docs/setup.md step 12). Rotate after launch week.
8. Create the `anthropic-triage` environment in the bot repo (setup step 8: main only, no reviewers). Triage keeps its key for QA. After the move to nwplus, optionally switch triage to federation (step 13), then delete the key.

## Me (next session)

1. First real run after setup: post a test report in the hotfix channel and follow it through triage, ticket post, fix job, publish job and watch. Fix whatever the live APIs disagree on (Slack file fields, the firebase preview comment format, workflow_run timing).
2. Check the preview channel id format against `firebase hosting:channel:list` and fix setup step 8 if it differs.
3. Check that Chromium's sandbox starts on the ubuntu-24.04 runner with the sysctl the workflows set.
4. On the first real fix run, confirm GitHub's OIDC claims match what the Worker checks (workflow_ref, job_workflow_ref, runner_environment) and that the agent's calls go through /anthropic.
4. Optional: an Actions-side digest if the account's cron triggers are taken (runbook).
5. Triage on msg 18 is fixed (now a duplicate of msg 17's navbar ticket); keep an eye on short screenshot replies in real nwHacks QA.
6. The plan path's user and egress setup was tested in Docker (Ubuntu 24.04, dummy token). Not yet on a real GitHub runner: check that the agent user can run pnpm, Playwright and claude from the paths the job sets up, and that the Firebase hosts in `egress` are enough for the build.
