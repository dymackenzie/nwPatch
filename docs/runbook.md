# Runbook

## Pause and resume

`/hotfix pause` in the hotfix channel (leads only). Triage keeps running and tickets still get posted, but no fix job starts until `/hotfix resume`. Fix it anyway still works while paused. To stop everything, disable the `ticket` workflow in the repo's Actions tab.

## Rotate keys

- Anthropic: the agent's key lives only in the Worker (`wrangler secret put ANTHROPIC_API_KEY`), triage's only in GitHub (`ANTHROPIC_API_KEY`). Make the new key in the same workspace, swap it, delete the old one. Once triage is on federation (setup step 13) it has no key; to cut it off, archive its federation rule in the Console.
- Slack: reinstall the app to rotate the bot token, then update `SLACK_BOT_TOKEN` in GitHub and the Worker (`wrangler secret put SLACK_BOT_TOKEN`). The signing secret rotates on the app's Basic Information page.
- `HOTFIX_API_SECRET`: set the new value in the Worker first, then in GitHub. Jobs in between fail with 401 and can be retried.
- GitHub App key: generate a new one, update `HOTFIX_APP_PRIVATE_KEY` (PEM) and the Worker's `GITHUB_APP_PRIVATE_KEY` (PKCS#8, see setup), then delete the old key on the App's page.
- Figma: tokens last 90 days at most. Make a new one, update `FIGMA_TOKEN`, put the new date in `figma.token_expires`, commit and run `pnpm --filter @nwplus/hotfix-worker run deploy` so the reminder knows.

- A lead's Claude plan token (setup step 12): each lead rotates their own after launch week. They run `claude setup-token` again, set the new one with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<their id> --repo nwplus/nwPatch`, and revoke the old one in their Claude account settings.

## Runs on a lead's plan

Only a connected lead's own press of "Fix with my Claude plan" or "Run the follow-up with my Claude plan" starts one, and it always runs on that person's plan, never anyone else's: Anthropic's terms only let a subscriber run Claude Code for their own work, and anything other people trigger uses the API key. Every post with one of these buttons (or Redo it with my Claude plan) @mentions the connected leads, so they can mute the hotfix channel and still hear when something waits on them. Each press allows one run. A fix made on a plan never follows up by itself: replies in its thread get the follow-up button instead. A lead's Fix it anyway or Retry always runs on the API. Several runs can share one plan; all fix jobs on a target, API and plan, are held to 3 at once, and a press past that gets told to try again. A plan that hits its usage limit mid-run leaves the ticket waiting with the buttons and a note with the reset time, not failed. If a run's build fails to reach a host, add it to the area's `egress` list in the target file. To connect or disconnect a lead, see setup step 12.

What the sandbox does and doesn't stop: it stops sudo, reading other processes, and sending data to arbitrary servers. It doesn't stop a report written to target the bot from leaking the token through the hosts that have to stay open: Anthropic's API (it accepts any account's key, so a planted key plus the Files API is a way out), the Google API front ends behind the Firebase and Fonts hosts (shared IPs serving many Google services), and DNS lookups. Nor does it stop the agent writing its own token into the patch or summary, which publish pushes and posts; the gates refuse lines and summaries that look like a token, but not an encoded one. So a lead reads the report before pressing, and rotates their token after launch week, or at once if a report looks crafted. The API path keeps no credential on the VM, which is why it stays the default.

## Re-enable the watcher's cron

GitHub turns off scheduled workflows after 60 days without repo activity. At each launch, open Actions, `watch`, and enable it if it says it's disabled. The Worker starts the watcher every 5 minutes while a fix is out (and the App's webhooks, once installed), so the cron is only the backstop. To check one ticket by hand: Run workflow with its id.

## The bot's branches

Once a ticket is merged, live or closed, the watch workflow's cleanup job deletes its branch on the target repo, and any follow-up side branch nobody pushed. It only deletes a branch whose commits are all the bot's (a merge from the base doesn't count), so a branch someone else committed to stays until they delete it. On the PAT fallback the bot commits as the PAT's owner with their GitHub noreply address, so that person's own commits made with the same address count as the bot's.

## When a PR conflicts

When GitHub says a bot PR conflicts with its base, the watcher says so once in the thread, with a link to GitHub's conflict editor and, with plans connected, Redo it with my Claude plan. Small conflicts are quickest in GitHub's editor. A redo merges the PR's branch into the latest base, has the agent resolve the conflicts and check the fix again (after shots only), and puts the result on a side branch. A lead reads that diff and presses Push to the PR, which replaces the PR's branch with it, but only if nobody pushed to the PR since the conflict was spotted. Anyone's commits on the PR stay in the redo's content, folded into the bot's one commit. A redo that fails, or leaves conflict markers in, changes nothing and leaves the ticket on its PR.

## Refresh the frame pack

Only `frames.yml` calls Figma's render endpoints, under a Worker lease so two never overlap. A design check that wants fresher frames asks the Worker, which starts at most one refresh an hour, and that refresh only renders if the Figma file changed. To force it: `/hotfix frames refresh` (leads, once an hour), then `/hotfix frames` to check the labels. On a rate limit the bot waits out Retry-After twice, then keeps the last pack and says so in the frames thread. Without a token, export FINAL FOR DEV's frames at 1x and post them in the pinned thread; the newest file with a name wins, and `frame_pack.labels` overrides a label.

## Launch day

1. Merge staging into prod as usual.
2. Right after, set `phase: live` in the target file, merge it, and redeploy the Worker. New PRs now go into prod.
3. Retarget the bot's open PRs: on each open `hotfix/*` PR, Edit, change the base to the prod branch. If one picks up unrelated commits, close it and press Retry on the ticket. Branches pushed under `pr_gate: none` that nobody opened a PR for yet: open them against the prod branch instead.
4. From then on each merged hotfix opens or updates one sync PR from prod into staging. Review it like any other PR.

## End of season

Set `phase: frozen` and redeploy the Worker. Reports get one reply saying the site is archived, and no jobs run. Remove the hotfix channel from the target if the next season reuses it.

## The Worker's cron

One trigger, every 5 minutes: it fails jobs past their time limit (and revokes their grants), resends triage dispatches that failed, starts queued fixes (3 at a time per target, 10 open branches at most, none while paused or past budget unless forced) and waiting follow-ups, and at 17:00 UTC posts the digest and the Figma reminder. The free plan allows 5 triggers per account; this uses one.

## When something looks stuck

- A fix job that says `exchange 409`: another run already holds that ticket, or the run already took one. Press Retry; prepare clears the old claim.
- A ticket stuck in `running`: the job crashed. Its run is in Actions under `ticket`. Patch it back with the API (`PATCH /api/tickets/<id>` with `{"state":"failed"}`) and press Retry.
- A follow-up that waits on a side branch (`pr_gate: none`, PR already open): read its compare link, then press Push to the PR. "Not pushed: the PR's branch moved" means someone pushed to the PR since; reply in the thread for a fresh follow-up.
- No preview link after 15 minutes: the shared preview site may be out of channels. Count them (setup step 7) and delete old ones.
- The model or GitHub returns 429s: wait, then Retry. The Anthropic console shows the workspace's spend and limits.
- A fix job that stops with "this job's budget is used up": the proxy reserves each call's worst case (max_tokens plus the request's size) before forwarding, so a long session can stop short of $3 in real spend. Press Fix it anyway or Retry for a fresh grant, or raise `per_job_usd`.

## Accepted risk: the fix VM

The fix job's VM keeps open network access and sudo, which the agent and the target's build both get. It holds nothing worth taking: no secrets are referenced in that job (CI checks), no dependency cache is shared with jobs that hold secrets, and its grant only reads that one ticket's inputs, posts a dozen screenshots to that ticket's thread, and spends up to that job's budget on Anthropic, for the job's time limit plus 5 minutes, and only while the ticket is running. What it hands to publish (the patch and summary) is validated, gated again and filtered on a fresh VM, and never run there.
