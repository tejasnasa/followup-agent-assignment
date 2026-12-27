import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Integration test files share one TEST_DATABASE_URL and truncate it.
    fileParallelism: false,
  },
  resolve: {
    alias: {
      "@": root,
    },
  },
});
