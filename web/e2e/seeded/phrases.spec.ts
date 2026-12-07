import { expect, test } from "@playwright/test";

// Phrases live search (DESIGN §6) on the seeded app: results follow typing, with no Go button,
// and pinyin matches without tones or spaces. Read-only.

test("Phrases search updates as you type", async ({ page }) => {
  await page.goto("/phrases");
  const list = page.getByTestId("phrase-list");
  await expect(list.getByText("高压锅")).toBeVisible();
  await expect(list.getByText("围兜")).toBeVisible();
  await expect(page.getByRole("button", { name: "Go" })).toHaveCount(0);

  const search = page.getByRole("searchbox", { name: "Search" });
  await search.pressSequentially("ya guo");
  await page.waitForURL(/\/phrases\?q=ya\+guo/);
  await expect(list.getByText("高压锅")).toBeVisible();
  await expect(list.getByText("围兜")).toHaveCount(0);

  await search.fill("zzzz");
  await expect(page.getByTestId("no-phrases")).toHaveText("No matching phrases.");

  await search.fill("");
  await expect(list.getByText("围兜")).toBeVisible();
  await expect(page).toHaveURL(/\/phrases$/);

  // A filter applies on change.
  await page.getByLabel("Kind").selectOption("sentence");
  await page.waitForURL(/kind=sentence/);
  await expect(list.getByText("高压锅")).toHaveCount(0);
});
