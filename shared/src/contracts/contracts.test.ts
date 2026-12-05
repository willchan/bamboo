import { describe, expect, it } from "vitest";
import { sharedConfig } from "../config";
import {
  ClaimedJob,
  ClientLogEntry,
  CompleteRequest,
  ExtractItem,
  ExtractTurnResult,
  ModelExtractTurnResultV8,
  PinyinJobInput,
  PinyinJobResult,
  ImportRequest,
  KnownRequest,
  NotificationsResponse,
} from "./index";

const item = {
  kind: "term",
  hanzi: "高压锅",
  english: "pressure cooker",
  note: null,
  heard_as: "gaoyaguo",
  example: { hanzi: "用高压锅煮。", english: null },
  usefulness: 4,
  tags: ["food"],
};

describe("contracts", () => {
  it("parse an extract result and enforce its limits", () => {
    expect(ExtractTurnResult.parse({ turn_kind: "decode", items: [item] }).items).toHaveLength(1);
    const many = Array.from({ length: sharedConfig.extraction.maxItems + 1 }, () => item);
    expect(ExtractTurnResult.safeParse({ turn_kind: "say", items: many }).success).toBe(false);
    expect(
      ExtractTurnResult.safeParse({ turn_kind: "say", items: [{ ...item, usefulness: 6 }] })
        .success,
    ).toBe(false);
    expect(
      ExtractTurnResult.safeParse({
        turn_kind: "say",
        items: [{ ...item, english: "x".repeat(121) }],
      }).success,
    ).toBe(false);
    // A v1 worker still sends `addressee`: accepted. v2 sends a short English `note`.
    expect(
      ExtractTurnResult.safeParse({ turn_kind: "say", items: [{ ...item, addressee: "yuesao" }] })
        .success,
    ).toBe(true);
    expect(
      ExtractTurnResult.safeParse({
        turn_kind: "say",
        items: [{ ...item, note: "x".repeat(sharedConfig.extraction.maxNoteChars + 1) }],
      }).success,
    ).toBe(false);
  });

  it("default an import's prompt text and `more`", () => {
    const r = ImportRequest.parse({
      kind: "text",
      origin: "web",
      turns_total: 1,
      turns: [{ reply_text: "高压锅", position: 0 }],
    });
    expect(r.turns[0]!.user_text).toBe("");
    expect(r.more).toBe(false);
  });

  it("cap known keys", () => {
    const keys = Array.from({ length: sharedConfig.imports.maxKnownKeys + 1 }, (_, i) => `k${i}`);
    expect(KnownRequest.safeParse({ turn_keys: keys }).success).toBe(false);
    expect(KnownRequest.safeParse({ turn_keys: keys.slice(1) }).success).toBe(true);
  });

  it("discriminate complete bodies on status", () => {
    expect(
      CompleteRequest.parse({ job_id: "j", attempt: 1, status: "failed", error: "x" }),
    ).toEqual({ job_id: "j", attempt: 1, status: "failed", error: "x" });
    expect(CompleteRequest.safeParse({ job_id: "j", attempt: 1, status: "failed" }).success).toBe(
      false,
    );
    expect(
      ClaimedJob.safeParse({
        job_id: "j",
        type: "extract_turn",
        attempt: 1,
        lease_expires_at: 1,
        input: { turn_id: "t", conversation_title: null, user_text: "", reply_text: "x" },
      }).success,
    ).toBe(true);
    // An older engine sends no `alerts` (§10 #118).
    expect(NotificationsResponse.parse({ notifications: [] })).toEqual({
      notifications: [],
      alerts: [],
    });
  });

  it("take a client log entry of fixed fields only", () => {
    const ok = {
      where: "save",
      kind: "stale",
      name: "UnrecognizedActionError",
      build: "dpl_abc123",
      page: "/review",
      attempts: 1,
      online: true,
    };
    expect(ClientLogEntry.parse(ok)).toEqual(ok);
    // No free text: a message, a path with an id, or text in a token field is refused.
    expect(ClientLogEntry.safeParse({ ...ok, message: "高压锅" }).success).toBe(false);
    expect(ClientLogEntry.safeParse({ ...ok, page: "/review/abc123" }).success).toBe(false);
    expect(ClientLogEntry.safeParse({ ...ok, name: "a b" }).success).toBe(false);
    expect(ClientLogEntry.safeParse({ ...ok, kind: "boom" }).success).toBe(false);
  });
});

describe("example pinyin contracts (§10 #107)", () => {
  const item = {
    kind: "term",
    hanzi: "走",
    english: "to go",
    note: null,
    heard_as: null,
    examples: [{ hanzi: "快走", english: "Go quickly." }],
    usefulness: 3,
    tags: [],
    pinyin: ["zǒu"],
    breakdown: null,
  };
  it("v8's model schema requires each example's reading; the API's makes it optional", () => {
    const v8 = (examples: unknown) =>
      ModelExtractTurnResultV8.safeParse({ turn_kind: "say", items: [{ ...item, examples }] })
        .success;
    expect(v8([{ hanzi: "快走", english: "Go quickly." }])).toBe(false);
    expect(v8([{ hanzi: "快走", english: "Go quickly.", pinyin: ["kuài", "zǒu"] }])).toBe(true);
    const api = (ex: object) =>
      ExtractItem.safeParse({ ...item, example: ex, examples: [ex] }).success;
    expect(api({ hanzi: "快走", english: null })).toBe(true);
    expect(api({ hanzi: "快走", english: null, pinyin: ["kuài", "zǒu"] })).toBe(true);
  });

  it("a pinyin job queued before it (no examples) still parses", () => {
    const old = { phrase_id: "p", hanzi: "走", context: [], slots: [], gemini: null };
    expect(PinyinJobInput.parse(old)).toEqual(old);
    expect(PinyinJobResult.parse({ gemini: null, referee: [] })).toEqual({
      gemini: null,
      referee: [],
    });
  });
});
