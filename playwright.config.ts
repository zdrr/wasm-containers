import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: { baseURL: "http://localhost:4173" },
  // `npm run build` first; `npm run test:browser` does both.
  webServer: { command: "npm run preview", url: "http://localhost:4173", reuseExistingServer: !process.env.CI },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    // Not verified yet. Install them with `npx playwright install firefox webkit`.
    // { name: "firefox", use: devices["Desktop Firefox"] },
    // { name: "webkit", use: devices["Desktop Safari"] },
  ],
});
