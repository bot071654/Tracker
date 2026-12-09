import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // scripts/**/*.test.mjs added in Phase 11, for serve-practice-pages.mjs's
    // pure path-resolution/MIME helpers - everything else stays src/**/*.test.ts.
    include: ["src/**/*.test.ts", "scripts/**/*.test.mjs"],
  },
});
