import { expect, test, type Page } from "@playwright/test";

// Will's pending iPhone checks, on the seeded app (scripts/seed-data.ts: due reviews, today's 5
// new cards already learning, 6 phrases waiting in Up next). In order: the second test uses up
// the waiting phrases.

/** What the server renders for Today, without running any client code. */
async function serverToggle(page: Page): Promise<string | null> {
  const html = await (await page.request.get("/")).text();
  const button = /<button[^>]*data-testid="nudge-toggle"[^>]*>/.exec(html)?.[0] ?? "";
  return /aria-checked="(\w+)"/.exec(button)?.[1] ?? null;
}

test("the reminder switch stays off after a reload, then turns back on", async ({ page }) => {
  await page.goto("/");
  const toggle = page.getByTestId("nudge-toggle");
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(toggle).toContainText("off");

  await page.reload();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(toggle).toContainText("off");
  expect(await serverToggle(page)).toBe("false");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(await serverToggle(page)).toBe("true");
});

test("Learn 3 more starts a round with 3 new cards", async ({ page }) => {
  await page.goto("/");
  // Today's 5 new cards are already learning, so new ones wait for the opt-in.
  await expect(page.getByTestId("today-summary")).toContainText("0 new");
  await page.getByRole("button", { name: "Learn 3 more" }).click();
  await page.waitForURL(/\/review\//);

  const progress = page.getByTestId("progress");
  await expect(progress).toHaveText(/^1 \/ \d+$/);
  const total = Number((await progress.textContent())!.split("/")[1]);
  let fresh = 0;
  for (let i = 1; i <= total; i++) {
    await expect(progress).toHaveText(`${i} / ${total}`);
    await expect(async () => {
      await page.getByRole("button", { name: "Show", exact: true }).click();
      await expect(page.getByRole("button", { name: /^Good/ })).toBeVisible({ timeout: 300 });
    }).toPass();
    // A first sight offers Already know.
    if (await page.getByRole("button", { name: "Already know" }).isVisible()) fresh++;
    await page.getByRole("button", { name: /^Good/ }).click();
  }
  expect(fresh).toBe(3);
  await expect(page.getByTestId("done-for-today")).toBeVisible();
});

/** Show the answer, retrying until the page has hydrated and the grades are up. */
async function reveal(page: Page) {
  await expect(async () => {
    await page.getByRole("button", { name: "Show", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Good/ })).toBeVisible({ timeout: 300 });
  }).toPass();
}

test("once caught up, Practice reviews known cards without changing the schedule", async ({
  page,
}) => {
  // Clear every ordinary round first (Good on everything).
  for (let r = 0; r < 10; r++) {
    await page.goto("/");
    const next = page.getByRole("button", { name: /^(Start|Optional: another round|Keep going)/ });
    if ((await next.count()) === 0) break;
    await next.first().click();
    await page.waitForURL(/\/review\//);
    const done = page.getByTestId("done-for-today");
    while (!(await done.isVisible())) {
      await reveal(page);
      await page.getByRole("button", { name: /^Good/ }).click();
      await expect(done.or(page.getByRole("button", { name: "Show", exact: true }))).toBeVisible();
    }
  }

  // The seed's known cards that aren't due (scripts/seed-data.ts `notDue`).
  await page.goto("/");
  const practice = page.getByRole("button", { name: /^Practice \d+ known cards?$/ });
  await expect(practice).toBeVisible();
  await practice.click();
  await page.waitForURL(/\/review\//);
  const progress = page.getByTestId("progress");
  await expect(progress).toHaveText(/^Practice · 1 \/ \d+$/);
  const total = Number((await progress.textContent())!.split("/")[1]);
  for (let i = 1; i <= total; i++) {
    await expect(progress).toHaveText(`Practice · ${i} / ${total}`);
    await reveal(page);
    await expect(page.getByRole("button", { name: /^Good/ })).toContainText("no change");
    await expect(page.getByRole("button", { name: /^Again/ })).toContainText("tomorrow");
    await page.getByRole("button", { name: /^Good/ }).click();
  }
  await expect(page.getByTestId("done-for-today")).toHaveText("✓ Practice done");
  // Every known card was practised today: nothing more to offer.
  await page.goto("/");
  await expect(page.getByTestId("done-for-today")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Practice/ })).toHaveCount(0);
});
