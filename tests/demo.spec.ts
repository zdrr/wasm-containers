import { expect, test } from "@playwright/test";

test("the demo page works", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  page.on("pageerror", (error) => problems.push(String(error)));

  await page.goto("/");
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
