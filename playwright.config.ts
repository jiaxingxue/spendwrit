import { defineConfig, devices } from "@playwright/test";

// E2E runs against PR previews (e2e-preview check). Origins come from env so
// the same tests run against previews, production or local wrangler dev.
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: process.env.SPENDWRIT_BUYER_URL ?? "http://127.0.0.1:8788",
    trace: "off"
  },
  projects: [
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "phone-chromium", use: { ...devices["Pixel 7"] }, grep: /@phone/ }
  ]
});
