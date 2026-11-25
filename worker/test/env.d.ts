import type { D1Migration } from "@cloudflare/vitest-plugin";

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      TEST_MIGRATIONS: D1Migration[];
      SLACK_SIGNING_SECRET: string;
      HOTFIX_API_SECRET: string;
      GITHUB_WEBHOOK_SECRET: string;
    }
  }
}
