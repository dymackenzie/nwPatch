import { defineConfig } from "vitest/config";

// Real CPU time per handler, measured in Node with process.cpuUsage (workerd's clock is frozen between I/O).
export default defineConfig({ test: { environment: "node", include: ["test/**/*.node.test.ts"] } });
