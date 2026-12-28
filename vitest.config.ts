import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "unit",
    environment: "node",
    globals: true,
    // Several suites do real image and file work; 5 s is too tight when all of them run at once.
    testTimeout: 20_000,
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"]
  }
});
