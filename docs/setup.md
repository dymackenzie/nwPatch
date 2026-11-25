# Setup

Everything here runs on accounts the club owns. Nothing in the repo holds a secret; each one goes into GitHub, Cloudflare or Slack once. Do the steps in order, since later ones need values from earlier ones.

## 1. GitHub repo and App (org owner)

Members can't create repos in the nwplus org, so an org owner does this.

1. Create the public repo `nwplus/hotfix-bot`, with Mackenzie and a second maintainer as admins. Push this repo to it.
2. Create a GitHub App owned by the org (Settings, Developer settings, GitHub Apps):
   - Repository permissions: Contents read and write, Pull requests read and write, Actions read, Metadata read.
   - Webhook: on, URL `https://<worker host>/github/webhooks` (fill in after step 2), a random secret (keep it for `GITHUB_WEBHOOK_SECRET`). Events: Pull request, Issue comment, Workflow run.
   - Install it on `nwplus/external-templates` and on `nwplus/hotfix-bot` (the Worker uses the second install to send `repository_dispatch`).
3. Generate a private key. The Worker needs it as PKCS#8: `openssl pkcs8 -topk8 -nocrypt -in app.pem -out app-pkcs8.pem`. Delete both files once they're stored.

Fallback while waiting on an owner: the repo under Mackenzie's account, plus a fine-grained PAT with contents and pull requests write on `external-templates` (`HOTFIX_PAT`) and contents write on the bot repo (`GITHUB_DISPATCH_TOKEN` in the Worker). Transfer the repo to nwplus later; the workflows don't change.

## 2. Cloudflare Worker and D1

On the club's Cloudflare account (fallback: Mackenzie's free account, moved later with `wrangler deploy` and a new request URL in the Slack app).

```sh
cd worker
pnpm exec wrangler login
pnpm exec wrangler d1 create hotfix-bot        # put the database_id in wrangler.toml
pnpm db:migrate
pnpm exec wrangler secret put SLACK_SIGNING_SECRET
pnpm exec wrangler secret put SLACK_BOT_TOKEN
pnpm exec wrangler secret put HOTFIX_API_SECRET   # a long random string; the same value goes in GitHub
pnpm exec wrangler secret put GITHUB_WEBHOOK_SECRET
pnpm exec wrangler secret put ANTHROPIC_API_KEY   # the agent's calls go through the Worker with it
pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < app-pkcs8.pem
pnpm deploy
```

`wrangler secret put` reads from the prompt or stdin, so no secret goes on the command line. The deploy prints the Worker's host. If the account's 5 cron triggers are already taken, remove `[triggers]` from `wrangler.toml` and see the runbook for running the digest from Actions.

## 3. Slack app

1. api.slack.com/apps, Create New App, From an app manifest, paste `slack-manifest.yml` with `WORKER_HOST` swapped for the Worker's host.
2. Request the install from a workspace admin. Keep it internal to the nwPlus workspace: apps distributed outside the Marketplace get 1 `conversations.replies` call a minute, which can't read a QA thread.
3. Add a second collaborator on the app.
4. Copy the Signing Secret and the Bot User OAuth Token into the Worker (step 2) and GitHub (step 5).
5. Invite the bot to the hotfix channel and to every channel a QA thread will live in (`/invite @hotfix-bot`), then put the hotfix channel's id and the leads' member ids in `targets/nwhacks-2027.yaml` (`slack.channels`, `slack.leads`; include the directors) and the content owner in `content.owner`.

## 4. Anthropic key

In the club's existing Anthropic org (a brand-new org can start in a lower tier), make a workspace just for the bot, a key in it, and a monthly spend limit on that workspace.

The key goes in two places: the Worker (step 2), which proxies the fix agent's calls so the key never reaches the VM the agent runs on, and the repo (step 5), for triage and the design check, which run in their own jobs with no agent. The Worker meters each fix job's spend against `per_job_usd` and stops it there. The workspace limit is the last line of defence behind that and the per-day budget.

## 5. Repo secrets and variables

In `nwplus/hotfix-bot`, Settings, Secrets and variables, Actions.

Secrets: `ANTHROPIC_API_KEY`, `SLACK_BOT_TOKEN`, `HOTFIX_API_SECRET`, `HOTFIX_APP_PRIVATE_KEY` (the original PEM is fine here), `FIGMA_TOKEN` (step 10), and `HOTFIX_PAT` only if you're on the PAT fallback.

Variables: `WORKER_URL` (`https://<worker host>`), `HOTFIX_APP_CLIENT_ID` (from the App's page), `FIREBASE_DEV_WEB_CONFIG` (the seven `NEXT_PUBLIC_FIREBASE_*=...` lines for the dev project, one per line; a variable because the values ship in the staging site's JS anyway), and optionally `HOTFIX_BOT_EMAIL` (the App's `<id>+<slug>[bot]@users.noreply.github.com`, so commits show the App's avatar).

Why the fix job gets none of these: it runs the agent and the target's build, and every secret a job references is loaded into its runner when the job starts, where a step with sudo can read it. So `ticket.yml` splits the work. `prepare` (its own VM, no agent) holds the Slack, Figma and API secrets and leaves the ticket's inputs in the Worker. `fix` references no secrets at all: it trades the run's GitHub OIDC token for a grant that only works for that one ticket, for two hours, up to its budget, and gets its inputs, files, Anthropic calls and screenshot uploads through the Worker with it. `publish` (a fresh VM) applies the patch, checks it again and opens the PR. `jobs/test/workflows.test.ts` fails CI if a secret ever lands in a job that runs the agent.

## 6. Protect the prod branch

Ask an org admin to require a PR on `nwhacks2027_main` before launch. A push there deploys prod, and the branch is unprotected today.

## 7. Count preview channels

Someone with Firebase access runs `firebase hosting:channel:list --site dev-nwplus-root --project nwplus-ubc-dev`. The site allows 50 channels including live, every external-templates PR from any site branch deploys there, and each lasts 10 days. Both Firebase projects are already on Blaze.

## 8. Delete preview channels on close (before QA)

A small PR to external-templates, reviewed by the team: a workflow that deletes a PR's preview channel when the PR closes, using the repo's existing `FIREBASE_SERVICE_ACCOUNT_NWPLUS_UBC_DEV` secret. Without it, merged hotfixes hold channels for 10 days and a busy QA week can hit the cap.

```yaml
name: Delete the PR's preview channel
on:
  pull_request:
    types: [closed]
permissions: {}
jobs:
  delete:
    runs-on: ubuntu-latest
    steps:
      - env:
          SA: ${{ secrets.FIREBASE_SERVICE_ACCOUNT_NWPLUS_UBC_DEV }}
          CHANNEL: pr${{ github.event.number }}-${{ github.head_ref }}
        run: |
          printf '%s' "$SA" > "$RUNNER_TEMP/sa.json"
          GOOGLE_APPLICATION_CREDENTIALS="$RUNNER_TEMP/sa.json" npx -y firebase-tools@13.0.0 \
            hosting:channel:delete "$CHANNEL" --site dev-nwplus-root --project nwplus-ubc-dev --force || true
          rm -f "$RUNNER_TEMP/sa.json"
```

Check the channel id format against the list from step 7 first (the deploy action names channels `pr<number>-<branch>`, cut to fit).

## 9. Slack app slot

If the nwPlus Slack is on the free plan, confirm there's a free app slot (10 max).

## 10. Figma (before QA starts)

Reporters post screenshots, never frames, so the bot looks up the matching frame itself.

1. Make a free Figma account on a club email (not a person's) and give it view access to the design file.
2. Create a personal access token with `file_content:read` and `file_metadata:read`. It lasts 90 days at most; put the expiry date in `figma.token_expires`. The bot reminds the leads 14, 7 and 1 days before.
3. Store it as `FIGMA_TOKEN` (step 5).
4. Paste the FINAL FOR DEV page link's file key and node id into the area's `figma` block (`page` takes `12-34` or `12:34`).
5. Post a message in the hotfix channel, pin it, and put its ts in `frame_pack.slack_thread` (Copy link, the `p1234567890123456` part is the ts without its dot).
6. Run `/hotfix frames refresh` once, then `/hotfix frames` to check the labels.

No token: someone with view access exports every page frame and state frame on FINAL FOR DEV as PNG at 1x in one go (viewers get the Export panel; HackCamp's file defaulted to 0.75x, so change it) and posts them in the pinned thread. Do it again whenever the design changes.
