import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000,
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:8788",
    viewport: { width: 1280, height: 860 },
  },
  webServer: {
    command: "./scripts/e2e-server.sh",
    url: "http://localhost:8788/api/student/state",
    timeout: 120_000,
    reuseExistingServer: !!process.env.E2E_REUSE,
  },
});
