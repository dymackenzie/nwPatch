# Runbook

## Pause and resume

`/hotfix pause` in the hotfix channel (leads only). Triage keeps running and tickets still get posted, but no fix job starts until `/hotfix resume`. Fix it anyway still works while paused. To stop everything, disable the `ticket` workflow in the repo's Actions tab.

## Rotate keys

- Anthropic: make a new key in the bot's workspace, update `ANTHROPIC_API_KEY` in GitHub and in the Worker (`wrangler secret put ANTHROPIC_API_KEY`), delete the old key.
- Slack: reinstall the app to rotate the bot token, then update `SLACK_BOT_TOKEN` in GitHub and the Worker (`wrangler secret put SLACK_BOT_TOKEN`). The signing secret rotates on the app's Basic Information page.
- `HOTFIX_API_SECRET`: set the new value in the Worker first, then in GitHub. Jobs in between fail with 401 and can be retried.
- GitHub App key: generate a new one, update `HOTFIX_APP_PRIVATE_KEY` (PEM) and the Worker's `GITHUB_APP_PRIVATE_KEY` (PKCS#8, see setup), then delete the old key on the App's page.
- Figma: tokens last 90 days at most. Make a new one, update `FIGMA_TOKEN`, put the new date in `figma.token_expires` and redeploy the Worker so the reminder knows.

## Re-enable the watcher's cron

GitHub turns off scheduled workflows after 60 days without repo activity. At each launch, open Actions, `watch`, and enable it if it says it's disabled. Webhooks drive the watcher anyway; the cron is the backstop for missed ones. To check one ticket by hand: Run workflow with its id.

## Refresh the frame pack

With `FIGMA_TOKEN` set, design checks refresh the pack themselves when the Figma file changed (checked at most hourly). To force it: `/hotfix frames refresh`, then `/hotfix frames` to check the labels. On a rate limit the bot keeps the last pack and says so in the thread. Without a token, export FINAL FOR DEV's frames at 1x and post them in the pinned thread; the newest file with a name wins, and `frame_pack.labels` overrides a label.

## Launch day

1. Merge staging into prod as usual.
2. Right after, set `phase: live` in the target file, merge it, and redeploy the Worker. New PRs now go into prod.
3. Retarget the bot's open PRs: on each open `hotfix/*` PR, Edit, change the base to the prod branch. If one picks up unrelated commits, close it and press Retry on the ticket.
4. From then on each merged hotfix opens or updates one sync PR from prod into staging. Review it like any other PR.

## End of season

Set `phase: frozen` and redeploy the Worker. Reports get one reply saying the site is archived, and no jobs run. Remove the hotfix channel from the target if the next season reuses it.

## Digest from Actions instead of the Worker cron

The Workers free plan allows 5 cron triggers per account. If they're taken, delete `[triggers]` in `worker/wrangler.toml`, deploy, and call the digest from a scheduled workflow instead (a `curl` to a small authenticated route on the Worker). Not built yet.

## When something looks stuck

- A fix job that says `exchange 409`: another run already holds that ticket, or the run already took one. Press Retry; prepare clears the old claim.
- A ticket stuck in `running`: the job crashed. Its run is in Actions under `ticket`. Patch it back with the API (`PATCH /api/tickets/<id>` with `{"state":"failed"}`) and press Retry.
- No preview link after 15 minutes: the shared preview site may be out of channels. Count them (setup step 7) and delete old ones.
- The model or GitHub returns 429s: wait, then Retry. The Anthropic console shows the workspace's spend and limits.
