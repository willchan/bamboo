// An extract_turn job released because Gemini was unavailable keeps its attempt (DESIGN §10 #124).
// Synthetic data only.
import { createTestDb, job, type Db } from "@bamboo/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimJob, completeJob, importPastedText } from "./capture";

const T0 = new Date("2026-11-10T03:00:00Z").getTime();
const TYPES = ["extract_turn" as const];

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(() => db.$client.close());

describe("a released extract_turn job", () => {
  it("goes back to queued without using up the attempt, however often", async () => {
    const imp = await importPastedText(db, "你好，今天怎么样？这是一个测试。", T0);
    if (!imp.ok) throw new Error(imp.error);
    for (let i = 0; i < 5; i++) {
      const c = await claimJob(db, T0 + i * 1000, TYPES);
      expect(c).toMatchObject({ type: "extract_turn", attempt: 1 });
      const r = await completeJob(
        db,
        { job_id: c!.job_id, attempt: 1, status: "released", error: "gemini unavailable" },
        T0 + i * 1000,
      );
      expect(r).toEqual({ ok: true, jobStatus: "queued" });
    }
    expect(await db.select().from(job).get()).toMatchObject({ status: "queued", attempt: 0 });
  });

  it("a failed attempt still counts, and a stale release changes nothing", async () => {
    await importPastedText(db, "你好，今天怎么样？这是一个测试。", T0);
    const c = await claimJob(db, T0, TYPES);
    const stale = await completeJob(
      db,
      { job_id: c!.job_id, attempt: 2, status: "released", error: "x" },
      T0,
    );
    expect(stale).toEqual({ ok: false, error: "stale_attempt" });
    await completeJob(db, { job_id: c!.job_id, attempt: 1, status: "failed", error: "x" }, T0);
    expect(await db.select().from(job).get()).toMatchObject({ status: "queued", attempt: 1 });
  });
});
