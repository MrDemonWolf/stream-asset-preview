import { defineConfig, devices } from "@playwright/test";

// Preview each production configuration on its own port and output directory.
const BASE = "http://localhost:4174/stream-asset-preview/";
const TWITCH_BASE = "http://localhost:4175/stream-asset-preview/";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "list" : "line",
  use: {
    baseURL: BASE,
    trace: "on-first-retry",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command:
        "npm run build -- --outDir node_modules/.cache/e2e && npm run preview -- --outDir node_modules/.cache/e2e --port 4174 --strictPort --bypass-lock",
      url: BASE,
      env: { VITE_TWITCH_CLIENT_ID: "" },
      timeout: 60_000,
    },
    {
      command:
        "npm run build -- --outDir node_modules/.cache/e2e-twitch && npm run preview -- --outDir node_modules/.cache/e2e-twitch --port 4175 --strictPort --bypass-lock",
      url: TWITCH_BASE,
      env: { VITE_TWITCH_CLIENT_ID: "browser-test-client" },
      timeout: 60_000,
    },
  ],
});
