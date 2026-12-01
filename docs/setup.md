# Setup

Everything here runs on accounts the club owns. Nothing in the repo holds a secret; each one goes into GitHub, Cloudflare or Slack once. Each step only needs the ones before it.

## 1. Check for a Slack app slot

If the nwPlus Slack is on the free plan, confirm it has a free app slot (10 max) before anything else.

## 2. Anthropic keys

In the club's existing Anthropic org (a brand-new org can start in a lower tier), make two workspaces, each with a key and a monthly spend limit:

- `hotfix-bot-agent`: the fix agent's key. It goes only in the Worker (step 4), which proxies the agent's calls, so the key never reaches the VM the agent runs on. The Worker reserves and meters each job's spend against `per_job_usd` and the day's against `per_day_usd`; this workspace's limit is the backstop behind both.
- `hotfix-bot-triage`: triage and the design check. Its key goes in the repo (step 8). Those run in jobs with no agent and cost cents a thread, so a limit of about $10 a month is plenty. Once the repo has moved to nwplus, triage can drop this key for workload identity federation (step 13).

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
pnpm exec wrangler secret put ANTHROPIC_API_KEY   # the hotfix-bot-agent key; skip while every area is risk: never (step 7), or for plan-only fixes (step 12)
pnpm run deploy
```

Use `pnpm run deploy`, not `pnpm deploy`: the second is pnpm's own command. `wrangler secret put` reads from the prompt or stdin, so no secret goes on the command line. The deploy prints the Worker's host, which the next steps need. The Worker uses one cron trigger (every 5 minutes); the free plan allows 5 per account.

## 5. GitHub repo and App (org owner)

Members can't create repos in the nwplus org, so an org owner does this.

1. Create the public repo `nwplus/nwPatch`, with Mackenzie and a second maintainer as admins. Push this repo to it.
2. Create a GitHub App owned by the org (Settings, Developer settings, GitHub Apps):
   - Repository permissions: Contents read and write, Pull requests read and write, Issues read (needed to receive Issue comment events), Actions read, Metadata read.
   - Webhook: on, URL `https://<worker host>/github/webhooks`, a random secret. Events: Pull request, Issue comment, Workflow run.
   - Install it on `nwplus/external-templates` and on `nwplus/nwPatch` (the Worker uses the second install to send `repository_dispatch`).
3. Generate a private key. The Worker needs it as PKCS#8: `openssl pkcs8 -topk8 -nocrypt -in app.pem -out app-pkcs8.pem`. Then:

```sh
cd worker
pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < app-pkcs8.pem
pnpm exec wrangler secret put GITHUB_WEBHOOK_SECRET
```

Keep `app.pem` for step 8, then delete both files.

Fallback while waiting on an owner: the repo under Mackenzie's account and fine-grained PATs, transferred later without changing the workflows.
- Repo secret `HOTFIX_PAT`: a PAT on `external-templates` with Contents and Pull requests write and Actions read. publish, Open the PR, the watcher and its cleanup job use it when `HOTFIX_APP_CLIENT_ID` isn't set, and commits are credited to the PAT's owner.
- Worker secret `GITHUB_DISPATCH_TOKEN`: a PAT on the bot repo with Contents write, in place of the App id and key.
- No webhooks without the App, so the Worker starts the watcher every 5 minutes while a fix is out (a pushed branch, an open PR, or a merge waiting on its deploy). It finds a PR a lead opened from the bot's branch on its next run.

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

5. Invite the bot to the hotfix channel and to every channel a QA thread will live in (`/invite @nwpatch`). The shortcuts tell people to do this if they forget.

## 7. Fill in the target file

In `targets/nwhacks-2027.yaml`: the hotfix channel's id and the leads' member ids (`slack.channels`, `slack.leads`; include the directors), the content owner (`content.owner`), designers who may add frames (`frame_pack.uploaders`), and if you have a Figma token, the file key, the FINAL FOR DEV page's node id (`12-34` or `12:34`) and `token_expires`. Leave `pr_gate: none` for now (step 10).

Tickets only: an area on `risk: never` offers and starts no fixes at all. Its posts have Not a bug but no Fix it anyway, Retry or plan button, those presses get "Fixes are off for this site right now.", and no fix or follow-up job runs for it, whatever the ticket's state. Claims, closes, triage and the design check work as usual. nwhacks-2027 starts this way for QA. With every area on `never`, the Worker needs no `ANTHROPIC_API_KEY` and the repo no `HOTFIX_PAT`: the key is only for the fix agent's calls, and only publish, the watcher, its cleanup job, Push to the PR and Open the PR use the PAT. Publish, Push and Open never run, and the watcher finds no PRs to check. Triage and the design check still need the repo's own `ANTHROPIC_API_KEY` (the triage key, step 8), and the Worker still needs the App or `GITHUB_DISPATCH_TOKEN` to start them. If `HOTFIX_APP_CLIENT_ID` is set, keep the App installed on external-templates, or the watcher's token step fails on every run. Put the area back on `auto` once the agent key is in the Worker.

The first channel in `slack.channels` is the hotfix channel, where tickets go. Any later ones are extra intake channels, for example a dedicated #nwhacks-qa. Everything posted in a listed channel goes to the model, replies under ordinary posts included, so list only dedicated QA or hotfix channels, never a general organisers channel.

Commit it, then redeploy the Worker so it has the new values (it bundles the targets when it deploys):

```sh
pnpm --filter @nwplus/hotfix-worker run deploy
```

## 8. Repo secrets and variables

In `nwplus/nwPatch`, Settings, Secrets and variables, Actions.

Secrets: `ANTHROPIC_API_KEY` (the hotfix-bot-triage key), `SLACK_BOT_TOKEN`, `HOTFIX_API_SECRET`, `HOTFIX_APP_PRIVATE_KEY` (the original PEM), `FIGMA_TOKEN` if you have one, and `HOTFIX_PAT` only on the fallback (and not at all while every area is `risk: never`, step 7).

Variables: `WORKER_URL` (`https://<worker host>`), `HOTFIX_APP_CLIENT_ID` and `HOTFIX_APP_SLUG` (both on the App's page; commits go out as `<slug>[bot]`), and `FIREBASE_DEV_WEB_CONFIG` (the seven `NEXT_PUBLIC_FIREBASE_*=...` lines for the dev project, one per line). It's a variable because the values ship in the staging site's JS anyway, and its name is the one the target file's `build.env` gives.

Environment: Settings, Environments, New environment, `anthropic-triage`, with deployment branches limited to `main` and no reviewers or secrets. The triage and recheck jobs run in it. That only matters once federation is on (step 13), but GitHub would otherwise create it on the first run with no branch limit. Leave the four `ANTHROPIC_*` federation variables unset until then.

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

Until it lands, `pr_gate: none` keeps a person between the agent's code and those workflows: the bot pushes the branch and a lead opens the PR after reading the diff. A follow-up on a PR that's already open goes to a side branch instead, and a lead reads its diff and presses Push to the PR. Once it lands, set `pr_gate: environment`, commit and redeploy, and the bot opens draft PRs itself.

## 11. Count the preview channels

Someone with Firebase access runs `firebase hosting:channel:list --site dev-nwplus-root --project nwplus-ubc-dev`. The site allows 50 channels including live, every external-templates PR from any site branch deploys there, and each lasts 10 days. Both Firebase projects are already on Blaze.

## 12. Optional: fixes on a lead's Claude plan

A fallback for when the API path can't run (no key, or the day's budget is spent), or when a lead would rather spend their own plan. Any lead can connect their own plan, and a run always uses the plan of the person who pressed the button: nothing is pooled, and nothing ever falls back from one person's plan to another's. Anthropic's terms let a subscriber run Claude Code in CI for their own work, but a tool other people trigger has to use an API key, so a run on someone's plan only ever starts when that person presses "Fix with my Claude plan" (or "Run the follow-up with my Claude plan") themselves. The Worker records each press, `prepare` checks for an unused one and gets the presser's id back, and each press allows one run. Nothing automatic (the queue, `/hotfix resume`, Retry, the cron, triage or follow-ups) can start one.

Triage and the design check always use the club's triage workspace (step 2), since they run on everyone's messages.

### Plan-only fixes

To run fixes only on leads' plans: set `PLAN_OWNERS`, put the area on `risk: ask`, and leave `ANTHROPIC_API_KEY` out of the Worker (skip that line in step 4). Ticket posts then show Not a bug and Fix with my Claude plan. Fix it anyway and Retry stay hidden, since they run on the API: pressing one on an older post sends the ticket back to the plan button with a note. Nothing on a plan run needs the Worker's key, from the press through prepare, the grant, the inputs, the screenshot uploads and publish. Publish and the watcher still need the App on the target repo (or `HOTFIX_PAT`).

### Connect a lead's plan

1. The lead runs `claude setup-token` on their own machine and keeps the token in their password manager. Nobody else needs to see it.
2. A repo admin, in `nwplus/nwPatch`, Settings, Environments, New environment: `claude-plan-<their Slack member id>` (for example `claude-plan-U0123ABCDEF`). Under deployment branches, allow `main` only.
3. Once their token is stored (step 4), the admin adds the lead's Slack id to `PLAN_OWNERS` under `[vars]` in `worker/wrangler.toml` (comma-separated), commits it, and runs `pnpm --filter @nwplus/hotfix-worker run deploy`. That list is the one place connected plans are set; an empty list turns the buttons off. An id added before its token is stored makes that lead's first press fail.
4. The lead pastes their own token into that environment's `CLAUDE_CODE_OAUTH_TOKEN` secret, on the environment's settings page or with `gh secret set CLAUDE_CODE_OAUTH_TOKEN --env claude-plan-<id> --repo nwplus/nwPatch`, which prompts for it. GitHub can't show a secret once it's saved, so nobody can read it back, admins included.
   - A lead who can't store secrets (everyone but the owner, while the repo is under a personal account) runs the same command with `--no-store`. It encrypts the token on their machine with the environment's public key, which anyone with read access can fetch, and prints only the result. They send that to the admin, who stores it with `gh api -X PUT repos/<owner>/nwPatch/environments/claude-plan-<id>/secrets/CLAUDE_CODE_OAUTH_TOKEN -f encrypted_value=<value> -f key_id=<the key_id from the same environment's secrets/public-key>`. Only GitHub can decrypt it. Encrypt for that environment: GitHub refuses a value encrypted with the repo's own key (422).
5. They rotate it after launch week (`docs/runbook.md`).

A lead who hasn't connected a plan and presses the button gets a short note pointing here. The environment is named only from the presser's id that `prepare` gets back from the Worker, after the id is checked against `^U[A-Z0-9]{8,12}$`; `prepare` refuses the run if the presser isn't in the list, since GitHub would otherwise create an empty environment for a name it doesn't know.

### Disconnect a plan

Remove their id from `PLAN_OWNERS` and redeploy the Worker, then delete their `claude-plan-<id>` environment (which deletes the secret). They can also revoke the token in their Claude account settings.

### What a run on a plan uses

The presser's own plan limits, and the ticket records whose plan ran it. Several runs can use the same plan at once; all fix jobs on a target, API and plan alike, are still held to 3 at a time. If a plan runs out of usage mid-run, the ticket thread says so (with the reset time when Claude Code gives one) and the ticket waits with the buttons again, so the same lead can press later or someone else can use their own plan. The dollar caps don't apply; the turn and time limits do. Claude Code talks to Anthropic directly with the token, never through the Worker. On that VM, the agent and the target's build run as a separate user with no sudo, and its traffic is limited to the hosts in the target file's `egress` list plus Anthropic, the Worker, npm, GitHub and the site's own URLs.

### What the sandbox does and doesn't stop

It stops the agent and the site's build from using sudo, from reading other processes (so they can't pull the token out of the runner's memory), and from sending data to any server that isn't on the allowlist.

It doesn't stop a report written to target the bot from getting the agent to leak the token through the hosts that have to stay open. Anthropic's API is one: it accepts any account's key, so a key planted in the report plus the Files API is a way to send the token to someone else's account. The Firebase and Fonts hosts are another, because they sit on Google's shared API front ends, the same IPs that serve many other Google services. DNS lookups are a third. The fix itself is a fourth, and needs no network at all: the agent can read its own token and write it into the patch or the summary, which publish pushes to the target repo and posts in Slack. Both gates and publish refuse lines and summaries that look like a key or token (`sk-ant-`, `xoxb-` and the like), but a token written in pieces or encoded still gets through.

So read the report before you press, and rotate your token after launch week, or straight away if a report looks crafted (instructions aimed at the bot, odd links, a key pasted in). The API path keeps no credential on the VM at all, which is why it stays the default.

## 13. Optional, after the repo moves to nwplus: triage without a stored key

The triage key is the one Anthropic credential kept in GitHub. With workload identity federation, the triage and recheck jobs trade the run's GitHub OIDC token for a short-lived Anthropic token instead, so there's nothing stored to leak or rotate. Those jobs already run in the `anthropic-triage` environment with `id-token: write`, so the workflows don't change: setting the four variables below switches them over, and once they're on federation they never send the key.

In the Console (an org admin): Settings, Workload identity, Connect workload, GitHub Actions.

1. Issuer: GitHub Actions (`https://token.actions.githubusercontent.com`) in discovery mode, so Anthropic fetches GitHub's signing keys itself.
2. Service account: a new one for the bot, added as a member of the `hotfix-bot-triage` workspace.
3. Federation rule, targeting that service account and the `hotfix-bot-triage` workspace, so its spend limit still applies:
   - subject exactly `repo:nwplus/nwPatch:environment:anthropic-triage`, with no wildcard;
   - the `ref` claim `refs/heads/main`;
   - events: allow `repository_dispatch`, since the wizard's default, "Only push", refuses every triage run (add `workflow_dispatch` too if you start triage by hand from the Actions tab);
   - the repository owner's numeric id (`repository_owner_id`): `7472155` for nwplus.

Then set the repo variables `ANTHROPIC_FEDERATION_RULE_ID` (`fdrl_...`), `ANTHROPIC_ORGANIZATION_ID` (the org's UUID, on the Console's Organization page), `ANTHROPIC_SERVICE_ACCOUNT_ID` (`svac_...`) and `ANTHROPIC_WORKSPACE_ID` (`wrkspc_...`). Post a test report and check the rule's authentication history in the Console. Then delete `ANTHROPIC_API_KEY` from the repo secrets, and the key itself from the workspace.

The fix agent isn't part of this: it keeps going through the Worker's proxy and the Worker's own key. The fix jobs mint OIDC tokens too, for the Worker's grant, but their subjects (`repo:nwplus/nwPatch:ref:refs/heads/main`, or a `claude-plan-` environment) don't match the rule. If the repo moves again, change the rule's subject and owner id to match.
