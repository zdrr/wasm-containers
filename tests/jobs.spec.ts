import { expect, test } from "@playwright/test";

test("edit and run JavaScript in the demo", async ({ page }) => {
  await page.goto("/");
  await page.locator("summary").click();
  await page.locator("#source").fill("console.log('the answer', 21 * 2)");
  await page.locator("#run").click();
  await expect(page.getByRole("log")).toContainText("the answer 42");
  await expect(page.getByRole("log")).toContainText("exit code 0");
});

test("compile Rust, surface warnings and propagate test failures", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/");
  await page.locator("summary").click();
  const run = async (mode: string, text: string) => {
    await page.locator("#language").selectOption(mode);
    await page.locator("#source").fill(text);
    await page.locator("#run").click();
    await expect(page.locator("#run")).toBeEnabled({ timeout: 90_000 });
    return page.locator("#log .note").last().innerText();
  };
  expect(await run("rust", 'fn main() { println!("hello rust"); }')).toContain("exit code 0");
  await expect(page.getByRole("log")).toContainText("hello rust");
  expect(await run("lint", "fn main() { let unused = 42; }")).toContain("exit code 0");
  await expect(page.getByRole("log")).toContainText("unused variable");
  expect(await run("test", "#[test] fn pass() { assert_eq!(1, 1); }")).toContain("exit code 0");
  await expect(page.getByRole("log")).toContainText("1 passed");
  expect(await run("test", "#[test] fn fail() { assert_eq!(1, 2); }")).toContain("exit code 134");
  await expect(page.getByRole("log")).toContainText("test fail");
});

test("Cargo builds serde with derive and runs its consumer's test", async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto("/");
  await page.locator("summary").click();
  await page.locator("#language").selectOption("cargo");
  await expect(page.locator("#source")).toHaveValue(/derive\(serde::Serialize\)/);
  await page.locator("#run").click();
  await expect(page.locator("#run")).toBeEnabled({ timeout: 280_000 });
  await expect(page.getByRole("log")).toContainText("test derives_serialize ... ok");
  await expect(page.getByRole("log")).toContainText("exit code 0");
});
