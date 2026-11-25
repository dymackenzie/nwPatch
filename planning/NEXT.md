# Next steps (as of 2026-11-24, after the secrets split)

Build order 1 to 4 is written. Steps 1 and 3 are tested locally. Steps 2 and 4 are unit and Worker tested but have never run against real Slack, GitHub or Cloudflare.

## You (Mackenzie)

1. Read and rewrite README.md in your words. ZeroGPT scores the draft at 100%, and your own PR sample scores 53.9%, so no assistant rewrite will get it under 10%.
2. Setup, in order (now also `wrangler secret put ANTHROPIC_API_KEY` in the Worker, and FIREBASE_DEV_WEB_CONFIG as a repo variable, not a secret): docs/setup.md steps 1 to 10. The blockers for QA on Fri Nov 27 are: the repo and App (or the PAT fallback), the Worker and D1, the Slack app install, the Anthropic key, and the repo secrets.
3. Fill in targets/nwhacks-2027.yaml: the hotfix channel id, leads (with directors), the content owner, the frame pack thread ts, the Figma file and page, and token_expires.
4. Land setup step 8 (delete preview channels on close) in external-templates before QA.
5. Commit: nothing is committed yet. The commit split I'd suggest is in the session summary.

## Me (next session)

1. First real run after setup: post a test report in the hotfix channel and follow it through triage, ticket post, fix job, publish job and watch. Fix whatever the live APIs disagree on (Slack file fields, the firebase preview comment format, workflow_run timing).
2. Check the preview channel id format against `firebase hosting:channel:list` and fix setup step 8 if it differs.
3. On the first real fix run, confirm GitHub's OIDC claims match what the Worker checks (workflow_ref, job_workflow_ref, runner_environment) and that the agent's calls go through /anthropic.
4. Optional: an Actions-side digest if the account's cron triggers are taken (runbook).
5. Triage on msg 18 is fixed (now a duplicate of msg 17's navbar ticket); keep an eye on short screenshot replies in real nwHacks QA.
