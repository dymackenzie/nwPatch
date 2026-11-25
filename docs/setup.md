# Setup

Everything here runs on accounts the club owns. Nothing in the repo holds a secret; each one goes into GitHub, Cloudflare or Slack once. Each step only needs the ones before it.

## 1. Check for a Slack app slot

If the nwPlus Slack is on the free plan, confirm it has a free app slot (10 max) before anything else.

## 2. Anthropic keys

In the club's existing Anthropic org (a brand-new org can start in a lower tier), make two workspaces, each with a key and a monthly spend limit:

- `hotfix-bot-agent`: the fix agent's key. It goes only in the Worker (step 4), which proxies the agent's calls, so the key never reaches the VM the agent runs on. The Worker reserves and meters each job's spend against `per_job_usd` and the day's against `per_day_usd`; this workspace's limit is the backstop behind both.
- `hotfix-bot-triage`: triage and the design check. It goes in the repo (step 8). Those run in jobs with no agent and cost cents a thread, so a small limit is enough.

## 3. Figma token (optional, before QA)

Reporters post screenshots, never frames, so the bot looks up the matching frame itself. Make a free Figma account on a club email (not a person's), give it view access to the design file, and create a personal access token with `file_content:read` and `file_metadata:read`. It lasts 90 days at most; note the expiry date for step 7. Without a token, someone exports the frames by hand instead (step 9).

## 4. Cloudflare Worker and D1

On the club's Cloudflare account (fallback: Mackenzie's free account, moved later with a deploy there and a new request URL in the Slack app).

```sh
cd worker
pnpm exec wrangler login
pnpm exec wrangler d1 create hotfix-bot        # put the database_id in wrangler.toml
pnpm run db:migrate
pnpm exec wrangler secret put HOTFIX_API_SECRET   # a long random string; the same value goes in GitHub
pnpm exec wrangler secret put ANTHROPIC_API_KEY   # the hotfix-bot-agent key
pnpm run deploy
```

Use `pnpm run deploy`, not `pnpm deploy`: the second is pnpm's own command. `wrangler secret put` reads from the prompt or stdin, so no secret goes on the command line. The deploy prints the Worker's host, which the next steps need. The Worker uses one cron trigger (every 5 minutes); the free plan allows 5 per account.

## 5. GitHub repo and App (org owner)

Members can't create repos in the nwplus org, so an org owner does this.

1. Create the public repo `nwplus/hotfix-bot`, with Mackenzie and a second maintainer as admins. Push this repo to it.
2. Create a GitHub App owned by the org (Settings, Developer settings, GitHub Apps):
   - Repository permissions: Contents read and write, Pull requests read and write, Issues read (needed to receive Issue comment events), Actions read, Metadata read.
   - Webhook: on, URL `https://<worker host>/github/webhooks`, a random secret. Events: Pull request, Issue comment, Workflow run.
   - Install it on `nwplus/external-templates` and on `nwplus/hotfix-bot` (the Worker uses the second install to send `repository_dispatch`).
3. Generate a private key. The Worker needs it as PKCS#8: `openssl pkcs8 -topk8 -nocrypt -in app.pem -out app-pkcs8.pem`. Then:

```sh
cd worker
pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < app-pkcs8.pem
pnpm exec wrangler secret put GITHUB_WEBHOOK_SECRET
```

Keep `app.pem` for step 8, then delete both files.

Fallback while waiting on an owner: the repo under Mackenzie's account and fine-grained PATs, transferred later without changing the workflows.
- Repo secret `HOTFIX_PAT`: a PAT on `external-templates` with Contents and Pull requests write and Actions read. publish and watch use it when `HOTFIX_APP_CLIENT_ID` isn't set, and commits are credited to the PAT's owner.
- Worker secret `GITHUB_DISPATCH_TOKEN`: a PAT on the bot repo with Contents write, in place of the App id and key.
- No webhooks without the App, so the watcher runs on its 10-minute cron only.

## 6. Slack app

1. api.slack.com/apps, Create New App, From an app manifest, paste `slack-manifest.yml` with `WORKER_HOST` swapped for the Worker's host.
2. Request the install from a workspace admin. Keep it internal to the nwPlus workspace: apps distributed outside the Marketplace get 1 `conversations.replies` call a minute, which can't read a QA thread.
3. Add a second collaborator on the app.
4. Put the Signing Secret and the Bot User OAuth Token in the Worker:

```sh
cd worker
pnpm exec wrangler secret put SLACK_SIGNING_SECRET
pnpm exec wrangler secret put SLACK_BOT_TOKEN
```

5. Invite the bot to the hotfix channel and to every channel a QA thread will live in (`/invite @hotfix-bot`). The shortcuts tell people to do this if they forget.

## 7. Fill in the target file

In `targets/nwhacks-2027.yaml`: the hotfix channel's id and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), the content owner (`content.owner`), designers who may add frames (`frame_pack.uploaders`), and if you have a Figma token, the file key, the FINAL FOR DEV page's node id (`12-34` or `12:34`) and `token_expires`. Leave `pr_gate: none` for now (step 10).

Commit it, then redeploy the Worker so it has the new values (it bundles the targets when it deploys):

```sh
pnpm --filter @nwplus/hotfix-worker run deploy
```

## 8. Repo secrets and variables

In `nwplus/hotfix-bot`, Settings, Secrets and variables, Actions.

Secrets: `ANTHROPIC_API_KEY` (the hotfix-bot-triage key), `SLACK_BOT_TOKEN`, `HOTFIX_API_SECRET`, `HOTFIX_APP_PRIVATE_KEY` (the original PEM), `FIGMA_TOKEN` if you have one, and `HOTFIX_PAT` only on the fallback.

Variables: `WORKER_URL` (`https://<worker host>`), `HOTFIX_APP_CLIENT_ID` and `HOTFIX_APP_SLUG` (both on the App's page; commits go out as `<slug>[bot]`), and `FIREBASE_DEV_WEB_CONFIG` (the seven `NEXT_PUBLIC_FIREBASE_*=...` lines for the dev project, one per line). It's a variable because the values ship in the staging site's JS anyway, and its name is the one the target file's `build.env` gives.

The fix job, which runs the agent, references none of the secrets: every secret a job references is loaded into its runner when it starts, where a step with sudo can read it. So `ticket.yml` splits the work. `prepare` and `publish` hold the secrets and run no agent or target code. `fix` trades its GitHub OIDC token for a grant that only works for that ticket while it runs, and gets its inputs, Slack files, Anthropic calls and screenshot upload through the Worker with it. `jobs/test/workflows.test.ts` fails CI if a secret or a dependency cache ever shows up where it shouldn't.

## 9. The frame pack

Post a message in the hotfix channel, pin it, and put its ts in `frame_pack.slack_thread` (Copy link; the `p1234567890123456` part is the ts without its dot), then commit and redeploy as in step 7.

- With a Figma token: run `/hotfix frames refresh` once, then `/hotfix frames` to check the labels.
- Without one: someone with view access exports every page frame and state frame on FINAL FOR DEV as PNG at 1x in one go (viewers get the Export panel; HackCamp's file defaulted to 0.75x, so change it) and posts them in the pinned thread. Do it again whenever the design changes. Only the bot's uploads and those from `frame_pack.uploaders` count.

## 10. Lock down external-templates (before QA)

`docs/target-repo-changes.md` has the exact YAML. It's a PR for the external-templates team to review:

1. Top-level `permissions: contents: read` in all three workflows.
2. A `hotfix-preview` environment with the leads as reviewers, which gates the preview and Lighthouse jobs for `hotfix/*` PRs only.
3. A workflow that deletes a PR's preview channels when it closes.
4. Branch protection (an org admin turns this on): a PR with one approval and no force pushes on `nwhacks2027_main`; no force pushes or deletion on `nwhacks2027_dev`.

Until it lands, `pr_gate: none` keeps a person between the agent's code and those workflows: the bot pushes the branch and a lead opens the PR after reading the diff. Once it lands, set `pr_gate: environment`, commit and redeploy, and the bot opens draft PRs itself.

## 11. Count the preview channels

Someone with Firebase access runs `firebase hosting:channel:list --site dev-nwplus-root --project nwplus-ubc-dev`. The site allows 50 channels including live, every external-templates PR from any site branch deploys there, and each lasts 10 days. Both Firebase projects are already on Blaze.

## 12. Optional: fixes on the owner's Claude plan

A fallback for when the API path can't run (no key, or the day's budget is spent), or when the owner would rather spend their plan. Anthropic's terms let a subscriber run Claude Code in CI for their own work, but a tool other people trigger has to use an API key. So a run on the plan only ever starts when the owner presses the button themselves: the Worker records each press, `prepare` checks for an unused one before the run, and each press allows one run. Nothing automatic (the queue, `/hotfix resume`, Retry, the cron, triage or follow-ups) can start one.

Triage and the design check always use the API key (step 2), since they run on everyone's messages.

1. On the owner's own machine, run `claude setup-token` and save the token in a password manager. Don't paste it anywhere else.
2. In `nwplus/hotfix-bot`, Settings, Environments, New environment, `claude-subscription`. Under deployment branches, allow `main` only. Add the environment secret `CLAUDE_CODE_OAUTH_TOKEN` with the token. Only the `fix-subscription` job uses this environment (CI checks).
3. Set the owner's Slack member id in two places: the repo variable `SUBSCRIPTION_OWNER`, and `SUBSCRIPTION_OWNER` under `[vars]` in `worker/wrangler.toml`, then `pnpm --filter @nwplus/hotfix-worker run deploy`. Empty turns the feature off.

Ticket posts then get a "Fix with <name>'s plan" button, and only the owner can press it. A run on the plan uses the owner's own plan limits, one at a time, and the dollar caps don't apply (the turn and time limits do). Claude Code talks to Anthropic directly with the token, never through the Worker. On that VM, the agent and the target's build run as a separate user with no sudo, and its traffic is limited to the hosts in the target file's `egress` list plus Anthropic, the Worker, npm, GitHub and the site's own URLs.
