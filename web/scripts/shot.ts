// `pnpm --filter web shot [paths…]` (DESIGN §8.6 "Verification loops"): phone screenshots
// (390×844 @2x) of each path in light and dark, signed in through the dev bypass. Starts its own
// `dev-seeded` server unless --base-url / SHOT_BASE_URL points at a running one; --prod-copy starts
// `dev-prod-copy` instead (shots then go to .shots/prod-copy/ and must never leave this machine).
// Prints every console error, page error and failed request, and exits 1 if there were any.
import { chromium, type Page } from "@playwright/test";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { prepareDevServer, startNext } from "./dev-server";

const LOCAL_CHROMIUM = "/opt/pw-browsers/chromium";
const SCHEMES = ["light", "dark"] as const;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "base-url": { type: "string" },
    "prod-copy": { type: "boolean", default: false },
    out: { type: "string" },
    port: { type: "string", default: "3211" },
  },
});
const paths = positionals.length ? positionals : ["/"];
const prodCopy = values["prod-copy"];
const out = path.resolve(
  import.meta.dirname,
  "..",
  values.out ?? (prodCopy ? ".shots/prod-copy" : ".shots"),
);

/** `/cleanup/receipts/abc?x=1` → `cleanup-receipts-abc-x-1`; `/` → `home`. */
const slug = (p: string) =>
  encodeURI(p)
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-|-$/g, "") || "home";

async function waitFor(url: string, ms: number, alive: () => boolean) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive()) throw new Error("the dev server exited before it was ready");
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for ${url}`);
}

let baseUrl = values["base-url"] ?? process.env.SHOT_BASE_URL;
let stop = () => {};
let serverLog = "";
if (!baseUrl) {
  const server = await prepareDevServer(prodCopy ? "prod-copy" : "seeded");
  const child = startNext(server, Number(values.port), true);
  child.stdout?.on("data", (d) => (serverLog += d));
  child.stderr?.on("data", (d) => (serverLog += d));
  stop = () => child.kill("SIGTERM");
  baseUrl = `http://localhost:${values.port}`;
  try {
    await waitFor(`${baseUrl}/sign-in`, 180_000, () => child.exitCode === null);
  } catch (err) {
    stop();
    console.error(`${(err as Error).message}\n${serverLog}`);
    process.exit(1);
  }
}

const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_PATH ?? (existsSync(LOCAL_CHROMIUM) ? LOCAL_CHROMIUM : undefined);
const browser = await chromium.launch(executablePath ? { executablePath } : {});
mkdirSync(out, { recursive: true });
const problems: string[] = [];
const files: string[] = [];

/**
 * Pseudo-paths: `/review/start` starts a round (the Start button's action) and shoots its first
 * card; `/review/back` does the same, then taps Show and shoots the answer (pinyin, buttons);
 * `/review/help` also opens the ⓘ How to grade sheet.
 * `/review/back/<hanzi>` grades cards Good until one whose answer shows that hanzi (the round's
 * order varies), on the server's database: use it on the throwaway seeded one.
 * `/review/more/<hanzi>` is the same with the term's "+N more" examples and first usage chip
 * opened (§10 #120). The next scheme
 * reopens the same round, which resumes at that card, so both schemes show the same one. Shoot one
 * `/review/…` path per run: a round left open changes what the next one starts.
 */
const roundUrls = new Map<string, string>();
const REVIEW_BACK_FIND = /^\/review\/(?:back|more)\/(.+)$/u;

/** `/review/more/…`: open the folded examples and the first usage chip's note. */
async function openMore(page: Page, p: string) {
  if (!p.startsWith("/review/more/")) return;
  const more = page.getByTestId("more-examples");
  if (await more.count()) await more.locator("summary").click();
  const chip = page.getByTestId("usage").getByRole("button").first();
  if (await chip.count()) await chip.click();
}

async function showAnswer(page: Page, timeout: number) {
  // Past the reveal guard (config.review.revealGuardMs) a tap shows the answer.
  await page.waitForTimeout(1000);
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await page.getByTestId("card-back").waitFor({ timeout });
}

/** `/review/help` is `/review/back` with the ⓘ "How to grade" sheet open. */
async function openHelp(page: Page, p: string) {
  if (p !== "/review/help") return;
  await page.getByRole("button", { name: "How to grade" }).click();
  await page.getByRole("dialog", { name: "How to grade" }).waitFor();
}

async function open(page: Page, p: string) {
  const timeout = 120_000;
  const find = REVIEW_BACK_FIND.exec(p)?.[1];
  if (p !== "/review/start" && p !== "/review/back" && p !== "/review/help" && !find)
    return page.goto(new URL(p, baseUrl).href, { waitUntil: "load", timeout });
  const resume = roundUrls.get(p);
  if (resume) {
    await page.goto(resume, { waitUntil: "load", timeout });
    await page.getByTestId("card-front").waitFor({ timeout });
    await showAnswer(page, timeout);
    await openMore(page, p);
    return openHelp(page, p);
  }
  await page.goto(new URL("/", baseUrl).href, { waitUntil: "load", timeout });
  await page.getByRole("button", { name: /^(Start|Optional: another round)/ }).click();
  await page.waitForURL(/\/review\//, { timeout });
  await page.getByTestId("card-front").waitFor({ timeout });
  if (p === "/review/start") return;
  await showAnswer(page, timeout);
  if (!find) return openHelp(page, p);
  const want = decodeURIComponent(find);
  // The answer's text without the ruby pinyin, so `泡打粉` matches `泡<rt>pào</rt>打…`.
  const shown = () =>
    page.getByTestId("card-back").evaluate((el) => {
      const c = el.cloneNode(true) as HTMLElement;
      for (const rt of c.querySelectorAll("rt")) rt.remove();
      return c.textContent ?? "";
    });
  for (let i = 0; !(await shown()).includes(want); i++) {
    if (i >= 30) throw new Error(`no card in the round shows ${want}`);
    await page.getByRole("button", { name: /^Good/ }).click();
    await page.getByTestId("card-front").waitFor({ timeout });
    await showAnswer(page, timeout);
  }
  // Let the grades land before the next scheme reloads the round.
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  roundUrls.set(p, page.url());
  await openMore(page, p);
}

try {
  for (const scheme of SCHEMES) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: scheme,
    });
    // Hide the Next dev-tools badge; real errors are still caught below.
    await context.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        const s = document.createElement("style");
        s.textContent = "nextjs-portal { display: none !important; }";
        document.head.append(s);
      });
    });
    const page = await context.newPage();
    let current = "/";
    page.on("console", (m) => {
      if (m.type() === "error") problems.push(`[${scheme} ${current}] console: ${m.text()}`);
    });
    page.on("pageerror", (e) => problems.push(`[${scheme} ${current}] page error: ${e.message}`));
    page.on("requestfailed", (r) => {
      const err = r.failure()?.errorText ?? "";
      // Navigations and RSC prefetches cancelled by the next navigation aren't failures.
      if (!err.includes("ERR_ABORTED"))
        problems.push(`[${scheme} ${current}] request failed: ${r.method()} ${r.url()} ${err}`);
    });
    page.on("response", (r) => {
      if (r.status() >= 400)
        problems.push(
          `[${scheme} ${current}] HTTP ${r.status()}: ${r.request().method()} ${r.url()}`,
        );
    });
    for (const p of paths) {
      current = p;
      // `load` with room for a cold `next dev` compile and big pages; then let the network settle, but don't fail a page that keeps polling.
      const started = Date.now();
      await open(page, p);
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      console.log(`${p} [${scheme}] loaded in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      await page.waitForTimeout(300);
      const file = path.join(out, `${slug(p)}-${scheme}.png`);
      // A `fullPage` capture leaves fixed elements (the bottom nav) where the first screen put
      // them, mid-image; growing the viewport to the page height puts them at the bottom.
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      await page.setViewportSize({ width: 390, height: Math.max(844, height) });
      await page.waitForTimeout(150);
      // `caret: "initial"`: the default "hide" sets an inline `caret-color` on every input, and on a
      // page still hydrating that is reported as a React hydration mismatch on `style`.
      await page.screenshot({ path: file, caret: "initial" });
      await page.setViewportSize({ width: 390, height: 844 });
      files.push(file);
    }
    await context.close();
  }
} catch (err) {
  problems.push(`shot failed: ${(err as Error).message}`);
} finally {
  await browser.close();
  stop();
}

for (const f of files) console.log(path.relative(process.cwd(), f));
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`\n${files.length} screenshot(s), no console errors or failed requests`);
process.exit(0);
