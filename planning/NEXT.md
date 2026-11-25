# Next steps (as of 2026-11-25, after review round 2)

Build order 1 to 4 is written. Steps 1 and 3 are tested locally. Steps 2 and 4 are unit and Worker tested but have never run against real Slack, GitHub or Cloudflare.

## You (Mackenzie)

1. Read and rewrite README.md in your words. ZeroGPT scores the draft at 100%, and your own PR sample scores 53.9%, so no assistant rewrite will get it under 10%.
2. Setup, in order (now also `wrangler secret put ANTHROPIC_API_KEY` in the Worker, and FIREBASE_DEV_WEB_CONFIG as a repo variable, not a secret): docs/setup.md steps 1 to 10. The blockers for QA on Fri Nov 27 are: the repo and App (or the PAT fallback), the Worker and D1, the Slack app install, the Anthropic key, and the repo secrets.
3. Fill in targets/nwhacks-2027.yaml: the hotfix channel id, leads (with directors), the content owner, the frame pack thread ts, the Figma file and page, and token_expires.
4. Send docs/target-repo-changes.md to the external-templates team before QA (permissions, the hotfix-preview environment, preview cleanup, branch protection). Keep pr_gate: none until it lands.
6. New setup since round 1: two Anthropic workspaces (agent key in the Worker only), repo variables HOTFIX_APP_SLUG and FIREBASE_DEV_WEB_CONFIG, the App's Issues: read permission. docs/setup.md has the order.
5. Commit: nothing is committed yet. The commit split I'd suggest is in the session summary.

7. Optional, the Claude plan path: run `claude setup-token`, make the `claude-subscription` environment (main only) with the token, and set SUBSCRIPTION_OWNER in the repo variables and wrangler.toml (docs/setup.md step 12). Rotate the token after launch week.

## Me (next session)

1. First real run after setup: post a test report in the hotfix channel and follow it through triage, ticket post, fix job, publish job and watch. Fix whatever the live APIs disagree on (Slack file fields, the firebase preview comment format, workflow_run timing).
2. Check the preview channel id format against `firebase hosting:channel:list` and fix setup step 8 if it differs.
3. Check that Chromium's sandbox starts on the ubuntu-24.04 runner with the sysctl the workflows set.
4. On the first real fix run, confirm GitHub's OIDC claims match what the Worker checks (workflow_ref, job_workflow_ref, runner_environment) and that the agent's calls go through /anthropic.
4. Optional: an Actions-side digest if the account's cron triggers are taken (runbook).
5. Triage on msg 18 is fixed (now a duplicate of msg 17's navbar ticket); keep an eye on short screenshot replies in real nwHacks QA.
6. The plan path's user and egress setup was tested in Docker (Ubuntu 24.04, dummy token). Not yet on a real GitHub runner: check that the agent user can run pnpm, Playwright and claude from the paths the job sets up, and that the Firebase hosts in `egress` are enough for the build.
