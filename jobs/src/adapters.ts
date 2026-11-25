import type { Area, Target } from "@nwplus/hotfix-targets";
import { github } from "./lib.ts";

// Adapters are keyed by the target file's `preview`, `verify` and `runner` fields; v1 has one of each.
export const previews: Record<
  Area["preview"],
  (repo: string, pr: number) => Promise<string | null>
> = {
  // FirebaseExtended/action-hosting-deploy comments the channel URL on the PR.
  "firebase-pr-comment": async (repo, pr) => {
    const comments = await github<{ body: string }[]>(
      `/repos/${repo}/issues/${pr}/comments?per_page=100`,
    );
    const re = new RegExp(`https://[a-z0-9-]+--pr${pr}-[a-z0-9-]+\\.web\\.app`);
    for (const c of comments.reverse()) {
      const m = c.body.match(re);
      if (m) return m[0];
    }
    return null;
  },
};

export const RUNNERS: Target["runner"][] = ["actions-public"];

export function assertRunner(t: Target) {
  // Private targets need a private runner so their code never reaches public logs. Not built yet.
  if (!RUNNERS.includes(t.runner)) throw new Error(`runner ${t.runner} isn't implemented`);
}
