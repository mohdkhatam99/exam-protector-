import { describe, it, expect } from "vitest";
import { examElapsed, baseRemaining, attemptRemaining, violationMessage, keepOptionOrder, type ExamRow } from "../../src/lib/exam";
import { shortName, ordinal, shuffle, randomPin, hashPassword, verifyPassword } from "../../src/lib/util";
import { validateQuestions } from "../../src/routes/admin";

const exam = (o: Partial<ExamRow>): ExamRow => ({
  id: 1, title: "Physics", duration_min: 10, pin: "123456", enabled: 1, state: "running",
  started_at: 0, paused_at: null, paused_total_ms: 0, ended_at: null, list_id: 1,
  board_visible: 1, board_name_mode: "full", created_at: 0, ...o,
});

describe("server timer", () => {
  it("counts elapsed time minus pauses", () => {
    expect(examElapsed(exam({ started_at: 1000, paused_total_ms: 500 }), 11_000)).toBe(9500);
  });
  it("freezes while paused", () => {
    const e = exam({ state: "paused", started_at: 0, paused_at: 60_000 });
    expect(baseRemaining(e, 999_999)).toBe(540_000);
  });
  it("adds per-student extra time", () => {
    const e = exam({ started_at: 0 });
    expect(attemptRemaining(e, { extra_ms: 120_000 }, 600_000)).toBe(120_000);
    expect(baseRemaining(e, 600_000)).toBe(0);
  });
  it("is full length before start and zero after end", () => {
    expect(baseRemaining(exam({ state: "idle", started_at: null }))).toBe(600_000);
    expect(attemptRemaining(exam({ state: "ended" }), { extra_ms: 60_000 })).toBe(0);
  });
});

describe("helpers", () => {
  it("shortens Latin and Arabic names", () => {
    expect(shortName("Ali Hassan")).toBe("Ali H.");
    expect(shortName("نور الهدى سالم")).toBe("نور س.");
    expect(shortName("Ali")).toBe("Ali");
  });
  it("formats alert messages", () => {
    expect(ordinal(1)).toBe("1st");
    expect(ordinal(2)).toBe("2nd");
    expect(ordinal(11)).toBe("11th");
    expect(violationMessage("Physics", "Ali", "tab_hidden", 2)).toBe("⚠️ Physics – Ali left the exam tab (2nd time)");
  });
  it("shuffles without losing items", () => {
    const a = [1, 2, 3, 4, 5, 6];
    expect(shuffle(a).sort()).toEqual(a);
  });
  it("makes 6-digit PINs", () => {
    for (let i = 0; i < 50; i++) expect(randomPin()).toMatch(/^\d{6}$/);
  });
  it("hashes and verifies passwords", async () => {
    const h = await hashPassword("s3cret-pass");
    expect(h.startsWith("pbkdf2$")).toBe(true);
    expect(await verifyPassword("s3cret-pass", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  });
});

describe("question validation", () => {
  it("accepts mcq and tf", () => {
    const q = validateQuestions([
      { type: "mcq", text: "Q", options: ["a", "b", "c"], correct: 2 },
      { type: "tf", text: "T", options: [], correct: 1 },
    ]);
    expect(q[1].options).toEqual(["True", "False"]);
  });
  it("rejects bad input", () => {
    expect(() => validateQuestions([{ type: "mcq", text: "Q", options: ["a"], correct: 0 }])).toThrow(/2–6/);
    expect(() => validateQuestions([{ type: "mcq", text: "Q", options: ["a", "b"], correct: 5 }])).toThrow();
    expect(() => validateQuestions([{ type: "essay", text: "Q", options: [], correct: 0 }])).toThrow();
    expect(() => validateQuestions([{ type: "mcq", text: "", options: ["a", "b"], correct: 0 }])).toThrow();
  });
});

describe("keepOptionOrder", () => {
  it("keeps options that refer to other options", () => {
    for (const o of ["كل ما ذكر صحيح.", "جميع ما ذكر صحيح.", "كل ما ذكر غير صحيح", "1 و 2 صحيحتان", "1 و 2 خاطئتان", "أ و ب", "لا شيء مما سبق", "كل ما ذُكر صحيح", "جميع الإجابات صحيحة", "كل الخيارات السابقة", "All of the above", "none of the above", "Both"])
      expect(keepOptionOrder(["x", "y", o]), o).toBe(true);
  });
  it("shuffles ordinary options", () => {
    expect(keepOptionOrder(["الصمت", "الإصرار على الكلام", "المشاركة في الغيبة", "إزعاج الآخرين"])).toBe(false);
    expect(keepOptionOrder(["التصدق بالمال", "التصدق بالقول المعروف", "100 درجة", "Newton"])).toBe(false);
  });
});
