import { expect, test } from "@playwright/test";

test("the demo accepts only one command while a process starts", async ({ page }) => {
  await page.goto("/");
  const spin = page.getByRole("button", { name: "Infinite loop" });
  await spin.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(page.getByRole("log")).toContainText("spinning");
  await expect(page.locator("#log .command")).toHaveCount(1);
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(spin).toBeEnabled();
});

test("the demo page works", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  page.on("pageerror", (error) => problems.push(String(error)));

  const response = await page.goto("/");
  expect(response?.headers()).toMatchObject({
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
  });
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  await expect(page.getByRole("status")).toContainText("Container ready");
  const log = page.getByRole("log");

  await page.getByRole("button", { name: "Hello world" }).click();
  await expect(log).toContainText("hello world");

  const line = page.locator("#line");
  await line.fill("cat");
  await line.press("Enter");
  await expect(page.getByRole("button", { name: "End input" })).toBeVisible();
  await line.fill("typed text");
  await line.press("Enter");
  await expect(log.locator(".stdout").last()).toHaveText("typed text\n");
  await page.getByRole("button", { name: "End input" }).click();
  await expect(page.getByRole("button", { name: "End input" })).toBeHidden();

  await page.getByRole("button", { name: "Infinite loop" }).click();
  await expect(log).toContainText("spinning");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(log).toContainText("exit code 137");
  expect(problems).toEqual([]);
});
