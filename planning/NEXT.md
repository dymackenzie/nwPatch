# Next steps (as of 2026-11-25, after review round 2)

Build order 1 to 4 is written. Steps 1 and 3 are tested locally. Steps 2 and 4 are unit and Worker tested but have never run against real Slack, GitHub or Cloudflare.

## Live test (2026-11-30)

Checked on Nov 30: the Worker deployed on Nov 27 has the plan-only code, D1 is migrated, GitHub's main matches, and triage made and posted 3 tickets on Nov 27 (all closed since). No fix has run yet, so everything from the plan button on is untested.

Steps 1 to 4 passed by Dec 1 (ticket kf32dv, PR #736), after two fixes: the agent user's temp folder (Me, item 6), and the watcher finding a PR by the bot's branch (before, only the App's webhook gave a ticket its PR number). Next: step 5 or 6.

Without the App there are no webhooks, and GitHub's cron for the watcher (PR opened, preview, merge, deploy) has fired every 5 to 11 hours since Nov 27. Since the Dec 1 deploy the Worker starts the watcher every 5 minutes while a fix is out; its first run linked #736 and posted the preview.

1. Post a small known bug with a screenshot in #nwhacks-qa. Expect eyes, then a ticket in #nwhacks-hotfix with only Not a bug and Fix with my Claude plan.
2. Another lead presses the plan button: "Connect your Claude plan first".
3. Mackenzie presses it. In Actions, ticket: prepare, fix-subscription, publish. Then a thread post with the diff link, and hotfix/<id> on external-templates.
4. Open the PR into nwhacks2027_dev from that link, wait for Firebase's preview, run the watcher: the preview link lands in the thread. (Once the Worker is deployed with the Dec 1 changes: press Open the PR instead, and the thread gets "PR: #<n>".)
5. Reply in the thread asking for a tweak: the follow-up button. Press it: a side branch post. Press Push to the PR.
6. Merge, wait for firebase_deploy: the thread says Merged, then Live, the ticket post says Live and has no buttons, and (once the Dec 1 cleanup change is pushed) the hotfix branch is gone from external-templates.
7. On the next fix: the diff link opens GitHub's PR form already filled in with the bot's title and body, and once a lead opens the PR, the thread gets "PR: #<n>" before the preview.
8. Redo (once the Worker is deployed with the Dec 1 changes): #736 already conflicts with nwhacks2027_dev in src/sections/market-sections.css. Wait for the conflict post in kf32dv's thread, press Redo it with my Claude plan, read the side branch's diff, press Push to the PR. The PR's conflict is gone and its diff is the fix on the latest base.

## Decided (Dec 1)

Plan runs stay on the owner's own press, wherever they run. Anthropic's Consumer Terms bar automated access except through an API key, and Claude Code's legal page says plan sign-in is for ordinary individual use, not for routing requests on other people's behalf. Fixes that start by themselves use the API key (`risk: auto`, up to $3 a fix). dyhome isn't used as a runner: the bot repo is public, a fix runs untrusted report text and the target's build scripts next to the family share, Hermes and the tailnet, and GitHub's runners are faster and free for public repos.

Checked again later on Dec 1: Claude Code's cloud scheduled tasks (code.claude.com/docs/en/routines, research preview) are the one documented way to run on a Pro or Max plan without a press. A schedule, an HTTP POST or a GitHub event starts one, and it draws on the plan's usage. Using them would move the fix run off Actions (the sandbox user, egress list, gate and screenshots get rebuilt around it) and needs the Claude GitHub App on external-templates. Not before QA.

## Audit (2026-11-26)

Fixed, each with a test: 1 (follow-ups on an open PR under pr_gate none go to a side branch, pushed by a lead's Push to the PR), 2, 3, 4, 5, 7 to 12, and the budget day now ends at midnight in Vancouver.

Left for after QA:

6. Fix-mode force-push can drop a person's commits on the bot's branch: the lease is read right before the push (jobs/src/publish.ts, the force-with-lease push).
13. Dead code: parseFigmaLink (jobs/src/frames.ts) and its test, diffSince (jobs/src/gate.ts), the small-change and question kinds (targets/src/schema.ts) and playbooks/small-change.md.
14. Copies that must change together: the price table (worker/src/grants.ts, jobs/src/model.ts) and the plan and push button builders (worker/src/app.ts, jobs/src/report.ts, jobs/src/publish.ts); move both into targets/src/shared.ts.

Also open: every reply on an open fix still starts a full agent run (only the empty-patch message changed).

## You (Mackenzie)

1. Read and rewrite README.md in your words. ZeroGPT scores the draft at 100%, and your own PR sample scores 53.9%, so no assistant rewrite will get it under 10%.
2. Setup, in order (FIREBASE_DEV_WEB_CONFIG as a repo variable, not a secret): docs/setup.md steps 1 to 10. The blockers for QA on Fri Nov 27 are: the repo and App (or GITHUB_DISPATCH_TOKEN), the Worker and D1, the Slack app install, the triage key (repo secret ANTHROPIC_API_KEY), and the repo secrets. QA runs fixes on a lead's Claude plan only (setup step 12): PLAN_OWNERS = U08QV6CJBGB, the site area on risk: ask, and no ANTHROPIC_API_KEY in the Worker, so ticket posts show Not a bug and Fix with my Claude plan. Plan runs still publish and watch, so they need the App installed on external-templates (or HOTFIX_PAT), and the lead's CLAUDE_CODE_OAUTH_TOKEN in the claude-plan-U08QV6CJBGB environment. The OIDC grant only works if BOT_REPO in wrangler.toml (dymackenzie/nwPatch) is the repo ticket.yml runs in. Once the agent key is in the Worker, set the area back to auto.
3. Fill in targets/nwhacks-2027.yaml: the hotfix channel id (then any dedicated QA channel, like #nwhacks-qa, after it; never a general one), leads (with directors), the content owner, the frame pack thread ts, the Figma file and page, and token_expires.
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
6. The plan path's user and egress setup was tested in Docker (Ubuntu 24.04, dummy token). The first real run showed what Docker couldn't: GitHub ignores a step's env for RUNNER_TEMP, so the agent user looked for the grant in the runner's own temp folder. sudo now sets it. Still not seen on a real runner: the agent user running pnpm, Playwright and claude (sudo keeps the runner's PATH, checked in Docker), and whether the Firebase hosts in `egress` are enough for the build.
7. Done and checked Dec 1: the Worker's cron starts the watcher every 5 minutes while a ticket is pr_open or merged.
8. Pushed Dec 1: the cleanup job in watch.yml (jobs/src/cleanup.ts) and the filled-in PR form link. Tested with stubs only; Slack's handling of `&amp;` in the link and the compare API on a real branch are unseen until a live run.
9. Pushed Dec 1: a "PR: #<n>" post in the thread when the bot finds a PR a lead opened (the watcher on the PAT; the Worker's webhook once the App is in, which needs a Worker deploy).
10. Pushed Dec 1: an Open the PR button on the diff link post (pr_gate none). A lead's press opens the PR with the form's title and body (ticket.yml open-pr, jobs/src/open.ts). It needs the Worker deployed (the press handler, the open_pr dispatch, the pr:<id> setting): until then a newly published fix fails when it saves the title and body, and cleanup skips done tickets until the Worker accepts the pr:<id> delete.
11. Pushed Dec 1: the redo for a PR that conflicts with its base. The watcher posts the conflict once per PR head (watch.ts), Redo it with my Claude plan starts a redo run (ticket.yml redo, fix.ts mergeForRedo and the prompt's redo section), publish puts it on a side branch off the latest base, and Push to the PR swaps it in with a force update, only while the PR's head is the one the watcher saw. Needs a push and a Worker deploy (the press, the redo press kind, the conflict:<id> setting). Tested with stubs and local git only: GitHub's mergeable_state on a real PR, the agent resolving real markers, and the deepen on a shallow checkout are unseen. Tested with stubs only: GitHub's 201 on a real PR and Slack's section limit on a real long summary are unseen.
12. Pushed and deployed Dec 1 evening (758db8b): until then no agent shell command has run on a real runner. agentEnv sets CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, and Claude Code 2.1.321 then runs every shell command in its sandbox, which needs bubblewrap and socat; the runner has no socat. Both fix jobs now install them. Seen: the three plan fixes at 01:14 UTC Dec 2 ran 11 turns with no shell, and the 21:41 redo on #736 passed the gate in 45 seconds with no build or after shots (then a lead pushed it to the PR). On the next run, check the agent step takes minutes, and whether Chromium's own sandbox starts inside Claude Code's (it may block nested user namespaces; shots failing would be the sign).
13. Pushed and deployed Dec 1 evening (8d734fb, Worker 8547c248): a post with a plan-only button (fix, follow-up, redo) @mentions the plan owners, so they can mute the hotfix channel (targets/src/shared.ts pingOwners, used by the jobs' post() and the Worker's note()). The jobs read the owners from /plans.
15. Not pushed yet (Dec 2): with the shell working, runs showed three more problems, now fixed. Inside Claude Code's sandbox the agent's home is read-only, so pnpm couldn't install: a workflow step now installs the target's packages first, outside it, as the agent user with no token. Chromium can't start its own sandbox in there, so shot.ts drops it only in the agent's shell (HOTFIX_AGENT_SHELL). And the site reads the nwPlus platform API now (staging api.seminus.io has 0 sponsors, prod api.nwplus.io has 15 and serves their logos), so the bot builds with build:prod and both hosts are in egress. Check on the next run: the install step says "installed", the build runs, and Chromium shots come back.
14. nwhacks2027_main is 5 commits ahead of nwhacks2027_dev: the team pushed sponsor hotfixes straight to main (Dec 2, 01:02 to 01:16 UTC). The bot fixes on dev under phase prelaunch, so it can't see the new carousel that nwhacks.io reports are about. Fast-forwarded dev to main (360ef38) on Dec 1 evening, so u929h6 and w9m997 can be rerun. ctcaay (only TELUS shows) is sponsor data in the platform, not code.
