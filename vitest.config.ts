import path from "node:path";
import { defineConfig } from "vitest/config";

// These suites compare global totals before and after writing fixtures.
// Run them one at a time after the other writers finish in bla_test.
const dashboardTotals = [
  "tests/integration/phase6-admin-staff.test.ts",
  "tests/integration/phase6-finance-support.test.ts",
  "tests/integration/phase9-security-review.test.ts",
  "tests/integration/step4-executive-home.test.ts",
  "tests/integration/step8-finance-console.test.ts",
  "tests/integration/step8-support-console.test.ts",
];

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    projects: [
      {
        test: {
          name: "app",
          include: ["tests/**/*.test.{ts,tsx}"],
          exclude: dashboardTotals,
        },
      },
      {
        test: {
          name: "dashboard-totals",
          include: dashboardTotals,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
    environment: "node",
    env: { BLA_CACHE_DISABLED: "1" },
    // Integration suites run against a real database (with bcrypt work in
    // the auth/delivery paths) on a small shared-CPU VM; the 5s default
    // timed out heavy journey tests under full-suite parallel load while
    // the same suites passed standalone. 60s still fails a genuinely
    // hung test.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
