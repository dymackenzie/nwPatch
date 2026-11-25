import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          SLACK_SIGNING_SECRET: "test-signing",
          HOTFIX_API_SECRET: "test-api",
          GITHUB_WEBHOOK_SECRET: "test-gh",
          SLACK_BOT_TOKEN: "xoxb-test",
          GITHUB_DISPATCH_TOKEN: "test-dispatch",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    exclude: ["test/**/*.node.test.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
  },
}));
