import { describe, expect, it } from "vitest";
import { config } from "../config";
import { ttsAlertText, ttsHealthTransition, type Synth } from "./tts-health";

const cfg = config.audio.neural.health;
const ok = (at: number): Synth => ({ at, ok: true });
const fail = (at: number, status: number): Synth => ({ at, ok: false, status });

describe("ttsHealthTransition", () => {
  // Regression (Dec 2026): every Azure request answered 401 for 8 days, nobody was told.
  it("trips on a run of 401s like the Dec 2026 outage", () => {
    const outage = Array.from({ length: 543 }, (_, i) => fail(1000 + i, 401));
    const t = ttsHealthTransition("ok", outage, cfg);
    expect(t).toMatchObject({ to: "broken", failures: 543, since: 1000 });
    expect(t?.to === "broken" && t.statuses).toEqual({ "401": 543 });
  });

  it("trips on a single 401 or 403 after the last ok", () => {
    expect(ttsHealthTransition("ok", [ok(1), fail(2, 403)], cfg)?.to).toBe("broken");
    expect(ttsHealthTransition("ok", [fail(1, 401), ok(2)], cfg)).toBeNull();
  });

  it("trips on enough consecutive non-transient failures, not fewer", () => {
    const n = cfg.consecutiveFailures;
    const run = (k: number) => Array.from({ length: k }, (_, i) => fail(10 + i, 500));
    expect(ttsHealthTransition("ok", [ok(1), ...run(n - 1)], cfg)).toBeNull();
    expect(ttsHealthTransition("ok", [ok(1), ...run(n)], cfg)?.to).toBe("broken");
  });

  it("doesn't trip on 429s or timeouts alone, however many", () => {
    const s = Array.from({ length: 50 }, (_, i) => fail(i, i % 2 ? 429 : 0));
    expect(ttsHealthTransition("ok", s, cfg)).toBeNull();
  });

  it("recovers on an ok while broken, and stays put otherwise", () => {
    expect(ttsHealthTransition("broken", [fail(1, 401), fail(2, 401), ok(3)], cfg)).toEqual({
      to: "ok",
      failures: 2,
    });
    expect(ttsHealthTransition("broken", [fail(1, 401)], cfg)).toBeNull();
    expect(ttsHealthTransition("broken", [], cfg)).toBeNull();
    expect(ttsHealthTransition("ok", [ok(1)], cfg)).toBeNull();
  });
});

describe("ttsAlertText", () => {
  it("is counts only and names the fix", () => {
    const text = ttsAlertText(
      { to: "broken", failures: 12, since: 0, statuses: { "401": 10, "0": 2 } },
      "UTC",
    );
    expect(text).toContain("12");
    expect(text).toContain("HTTP 401 ×10");
    expect(text).toContain("AZURE_SPEECH_KEY");
    expect(text).not.toMatch(/\p{Script=Han}/u);
    expect(ttsAlertText({ to: "ok", failures: 3 }, "UTC")).toContain("back");
  });
});
