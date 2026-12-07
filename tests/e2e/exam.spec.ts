import { test, expect } from "@playwright/test";
import {
  adminLogin, createExam, control, newStudent, enterPin, joinAs, startAnswering, choose,
  answerAllCorrectAndSubmit, simulateTabSwitch,
} from "./helpers";

test("full flow: create exam in UI → enable → join with PIN → answer → submit → board shows name and mark", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);

  // Create the exam through the admin UI.
  await ap.goto("/admin/#/exams");
  await ap.click("#new");
  await ap.fill("#dlg #t", "Chemistry");
  await ap.fill("#dlg #d", "10");
  await ap.locator("#dlg .list-checks label", { hasText: "Grade 10 - A" }).locator("input").check();
  await ap.locator("#dlg .list-checks label", { hasText: "Grade 10 - B" }).locator("input").check();
  await ap.click("#dlg button.primary");
  await expect(ap.locator("h1", { hasText: "Chemistry" })).toBeVisible();
  const examId = Number(ap.url().split("/").pop());

  await ap.click("#add-mcq");
  const q1 = ap.locator(".q-edit").nth(0);
  await q1.locator("[data-text]").fill("Water is made of hydrogen and …?");
  await q1.locator("[data-opt]").nth(0).fill("Helium");
  await q1.locator("[data-opt]").nth(1).fill("Oxygen");
  await q1.locator("[data-opt]").nth(2).fill("Nitrogen");
  await q1.locator("[data-opt]").nth(3).fill("Carbon");
  await q1.locator("[data-correct='1']").check();
  await ap.click("#add-tf");
  const q2 = ap.locator(".q-edit").nth(1);
  await q2.locator("[data-text]").fill("Gold is a metal.");
  await q2.locator("[data-correct='0']").check();
  await ap.click("#saveq");
  await expect(ap.locator(".toast")).toHaveText("Questions saved");

  // Not enabled yet → student sees "لا يوجد اختبار متاح" only if nothing else is on.
  const pin = (await ap.locator("#pin").innerText()).trim();
  expect(pin).toMatch(/^\d{6}$/);
  await ap.check("#en");
  await ap.click("#sf button.primary");
  await expect(ap.locator(".toast")).toHaveText("Settings saved");

  // Scoreboard screen shows only Chemistry.
  const boardCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const board = await boardCtx.newPage();
  await board.goto("/board/");
  await board.fill("#reg-name", "Screen T1");
  await board.click("#reg-form > button");
  await expect(board.getByText("Results coming soon")).toBeVisible();
  const screens = await (await admin.request.get("/api/admin/screens")).json();
  const sid = screens.screens.find((s: any) => s.name === "Screen T1").id;
  await admin.request.put(`/api/admin/screens/${sid}`, { data: { mode: "single", examIds: [examId], rotateSec: 15 } });
  await expect(board.getByText("Waiting for results…")).toBeVisible({ timeout: 10_000 });

  // Student joins.
  const st = await newStudent(browser);
  await expect(st.locator(".exam-card", { hasText: "Chemistry" })).toBeVisible({ timeout: 10_000 });
  // Two lists linked → student picks the group first, then the name.
  await enterPin(st, "Chemistry", pin);
  await expect(st.locator(".group-btn")).toHaveCount(2);
  await st.locator(".group-btn", { hasText: "Grade 10 - A" }).click();
  await expect(st.locator(".name-btn", { hasText: "Hana Khalil" })).toHaveCount(0); // group B student not shown
  await st.locator(".name-btn", { hasText: "Sara Ahmed" }).click();
  await st.click("#join");
  await expect(st.getByText("أنت في غرفة الانتظار")).toBeVisible();

  // Admin presses Start → student is let in.
  await ap.locator("#ctl [data-a='start']").click();
  await startAnswering(st);

  // Correct answers are never sent to the browser.
  const qResp = await st.request.get("/api/student/questions");
  const body = await qResp.text();
  expect(body).not.toContain("correct");

  for (let i = 0; i < 2; i++) {
    const t = await st.locator(".qtext").innerText();
    await choose(st, t.includes("Water") ? "Oxygen" : "صح");
    await expect(st.locator("#save")).toHaveText(/تم حفظ/);
    if (i === 0) await st.click("#next");
  }
  // Refresh mid-exam: answers survive.
  await st.reload();
  await startAnswering(st);
  await st.click("#grid");
  await expect(st.locator(".grid button.answered")).toHaveCount(2);
  await st.click("#submit");
  await expect(st.getByText("تم تسليم اختبارك ✅")).toBeVisible();
  await expect(st.getByText(/\d+\/\d+/)).toHaveCount(0); // no score shown to the student

  // Board shows "Sara Ahmed – 2/2", highlighted.
  const row = board.locator(".r", { hasText: "Sara Ahmed" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(row.locator(".m")).toHaveText("2/2");
  await expect(row).toHaveClass(/fresh/);

  // Results page lists the mark.
  await ap.goto(`/admin/#/results/${examId}`);
  await expect(ap.locator("tr", { hasText: "Sara Ahmed" })).toContainText("2/2");
  await expect(ap.locator("tr", { hasText: "Sara Ahmed" })).toContainText("Grade 10 - A");
});

test("two exams at once, wrong PIN, PIN of another exam, name taken, one device one exam", async ({ browser }) => {
  const { ctx: admin } = await adminLogin(browser);
  const bio = await createExam(admin, "Biology");
  const geo = await createExam(admin, "Geography");

  const a = await newStudent(browser);
  // wrong PIN
  await enterPin(a, "Biology", "000000");
  await expect(a.locator("#err")).toHaveText("رمز خاطئ لهذا الاختبار");
  // Geography PIN must not open Biology
  await a.fill("#pin", geo.pin);
  await a.click("#go");
  await expect(a.locator("#err")).toHaveText("رمز خاطئ لهذا الاختبار");
  await a.fill("#pin", bio.pin);
  await a.click("#go");
  await a.fill("#q", "Omar");
  await a.locator(".name-btn", { hasText: "Omar Yousef" }).click();
  await a.click("#join");
  await expect(a.getByText("أنت في غرفة الانتظار")).toBeVisible();

  // Second device: same name in the same exam is taken.
  const b = await newStudent(browser);
  await enterPin(b, "Biology", bio.pin);
  await b.locator(".group-btn", { hasText: "Grade 10 - A" }).click();
  await expect(b.locator(".name-btn", { hasText: "Omar Yousef" })).toBeDisabled();
  // Race: the API refuses even if the UI is stale.
  const omar = (await (await b.request.post("/api/student/verify", { data: { examId: bio.id, pin: bio.pin } })).json())
    .students.find((s: any) => s.name === "Omar Yousef");
  const taken = await b.request.post("/api/student/join", { data: { examId: bio.id, pin: bio.pin, studentId: omar.id } });
  expect(taken.status()).toBe(409);
  expect((await taken.json()).code).toBe("name_taken");
  // …and the same student can't be active in Geography at the same time (same list).
  const geoBusy = await b.request.post("/api/student/join", { data: { examId: geo.id, pin: geo.pin, studentId: omar.id } });
  expect((await geoBusy.json()).code).toBe("name_taken");

  // Device A can't join a second exam while in one.
  const verifyGeo = await (await a.request.post("/api/student/verify", { data: { examId: geo.id, pin: geo.pin } })).json();
  const hana = verifyGeo.students.find((s: any) => s.name === "Hana Khalil");
  const busy = await a.request.post("/api/student/join", { data: { examId: geo.id, pin: geo.pin, studentId: hana.id } });
  expect((await busy.json()).code).toBe("device_busy");

  // Device B joins Geography.
  await b.click(".back");
  await b.click(".back");
  await joinAs(b, "Geography", geo.pin, "Hana Khalil");
  await expect(b.getByText("أنت في غرفة الانتظار")).toBeVisible();

  // Start both with "Start all"-like calls, answer both.
  await control(admin, bio.id, "start");
  await control(admin, geo.id, "start");
  await startAnswering(a);
  await startAnswering(b);
  await answerAllCorrectAndSubmit(a);
  // B answers only the first question it is shown (right if it is the T/F one, wrong otherwise)
  const t = await b.locator(".qtext").innerText();
  await choose(b, t.includes("pick Correct") ? "Wrong 1" : "صح");
  await expect(b.locator("#save")).toHaveText(/تم حفظ/);
  await b.click("#grid");
  await b.click("#submit");
  await expect(b.getByText("تم تسليم اختبارك ✅")).toBeVisible();

  // Results are separated per exam.
  const rb = await (await admin.request.get(`/api/admin/exams/${bio.id}/results`)).json();
  const rg = await (await admin.request.get(`/api/admin/exams/${geo.id}/results`)).json();
  const sub = (r: any) => r.rows.filter((x: any) => x.status === "submitted");
  expect(sub(rb).map((x: any) => [x.name, x.score])).toEqual([["Omar Yousef", 2]]);
  expect(sub(rg).map((x: any) => [x.name, x.score, x.maxScore])).toEqual([["Hana Khalil", t.includes("pick Correct") ? 0 : 1, 2]]);

  // Board with both exams in split mode tags each name with its exam.
  await admin.request.post("/api/board/register", { data: { name: "Screen T2" } });
  const sid = (await (await admin.request.get("/api/admin/screens")).json()).screens.find((s: any) => s.name === "Screen T2").id;
  await admin.request.put(`/api/admin/screens/${sid}`, { data: { mode: "split", examIds: [bio.id, geo.id], rotateSec: 15 } });
  const boardCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const board = await boardCtx.newPage();
  await board.addInitScript(() => localStorage.setItem("ep_screen_name", "Screen T2"));
  await board.goto("/board/");
  await expect(board.locator(".col")).toHaveCount(2);
  // each student is listed in their own exam's column (the column header names the exam)
  await expect(board.locator(".col", { hasText: "Biology" }).locator(".r", { hasText: "Omar Yousef" })).toBeVisible();
  await expect(board.locator(".col", { hasText: "Geography" }).locator(".r", { hasText: "Hana Khalil" })).toBeVisible();
  await expect(board.locator(".col", { hasText: "Biology" }).locator(".r", { hasText: "Hana Khalil" })).toHaveCount(0);

  await control(admin, bio.id, "end");
  await control(admin, geo.id, "end");
});

test("tab switch alerts the admin monitor, 3 violations lock the student, admin unlocks and resets", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);
  const ex = await createExam(admin, "History");
  await control(admin, ex.id, "start");

  const st = await newStudent(browser);
  await joinAs(st, "History", ex.pin, "Yusuf Ibrahim");
  await startAnswering(st); // exam already running → straight in

  await ap.goto(`/admin/#/monitor/${ex.id}`);
  await expect(ap.locator("#mrows tr", { hasText: "Yusuf Ibrahim" })).toContainText("Answering");

  await simulateTabSwitch(st);
  await expect(st.locator("#overlay-title")).toHaveText("لقد غادرت الاختبار");
  await expect(st.locator("#overlay-text")).toContainText("التحذير 1 من 3");
  await expect(ap.locator(".feed .ev", { hasText: "History – Yusuf Ibrahim left the exam tab (1st time)" })).toBeVisible({ timeout: 8000 });
  await expect(ap.locator("#mrows tr", { hasText: "Yusuf Ibrahim" })).toContainText("Flagged");

  // copy is blocked and reported
  await st.click("#overlay-btn");
  await st.evaluate(() => document.dispatchEvent(new ClipboardEvent("copy", { cancelable: true })));
  await expect(ap.locator(".feed .ev", { hasText: "tried to copy" })).toBeVisible({ timeout: 8000 });

  await simulateTabSwitch(st);
  await expect(st.locator("#overlay-text")).toContainText("التحذير 2 من 3");
  await st.click("#overlay-btn");
  await simulateTabSwitch(st);
  await expect(st.locator("#overlay-title")).toHaveText("تم قفل اختبارك");
  await expect(ap.locator(".feed .ev", { hasText: "was locked after 3 violations" })).toBeVisible({ timeout: 8000 });
  const row = ap.locator("#mrows tr", { hasText: "Yusuf Ibrahim" });
  await expect(row).toContainText("Locked");

  // Locked students can't save answers.
  const q = (await admin.request.get(`/api/admin/exams/${ex.id}`)).ok();
  expect(q).toBeTruthy();
  const save = await st.request.post("/api/student/answer", { data: { questionId: 1, choice: 0 } });
  expect(save.status()).toBe(423);

  // Admin unlocks → student goes back through the fullscreen gate.
  await row.locator("[data-x='unlock']").click();
  await expect(st.locator("#start")).toBeVisible({ timeout: 8000 });
  await startAnswering(st);

  // Admin resets → name freed, student returns to the exam list.
  await row.locator("[data-x='reset']").click();
  await expect(st.locator(".exam-card", { hasText: "History" })).toBeVisible({ timeout: 15_000 });
  const v = await (await st.request.post("/api/student/verify", { data: { examId: ex.id, pin: ex.pin } })).json();
  expect(v.students.find((s: any) => s.name === "Yusuf Ibrahim").taken).toBe(0);
  await control(admin, ex.id, "end");
});

test("auto-submit when time ends", async ({ browser }) => {
  test.setTimeout(150_000);
  const { ctx: admin } = await adminLogin(browser);
  const ex = await createExam(admin, "Quick quiz", { durationMin: 1 });
  const st = await newStudent(browser);
  await joinAs(st, "Quick quiz", ex.pin, "Ali Hassan");
  await control(admin, ex.id, "start");
  await startAnswering(st);
  const t = await st.locator(".qtext").innerText();
  await choose(st, t.includes("pick Correct") ? "Correct" : "صح");
  await expect(st.locator("#save")).toHaveText(/تم حفظ/);

  // Wait out the 1-minute timer (+ grace) without submitting.
  await expect(st.getByText("تم تسليم اختبارك ✅")).toBeVisible({ timeout: 80_000 });
  const r = await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json();
  const ali = r.rows.find((x: any) => x.name === "Ali Hassan");
  expect(ali.status).toBe("submitted");
  expect(ali.submitReason).toBe("time");
  expect(ali.score).toBe(1);

  // Late answers are rejected by the server.
  const late = await st.request.post("/api/student/answer", { data: { questionId: 1, choice: 0 } });
  expect(late.status()).toBe(409);
});

test("empty state updates without refresh when an exam is enabled", async ({ browser }) => {
  const { ctx: admin } = await adminLogin(browser);
  // Disable everything that is enabled.
  const { exams } = await (await admin.request.get("/api/admin/exams")).json();
  for (const e of exams) if (e.enabled) await admin.request.put(`/api/admin/exams/${e.id}`, { data: { enabled: false } });
  const st = await newStudent(browser);
  await expect(st.getByText("لا يوجد اختبار متاح")).toBeVisible();
  await admin.request.put(`/api/admin/exams/9001`, { data: { enabled: true } });
  await expect(st.locator(".exam-card", { hasText: "Physics" })).toBeVisible({ timeout: 10_000 });
});

test("PIN attempts are rate limited per device", async ({ browser }) => {
  const st = await newStudent(browser);
  await st.request.get("/api/student/state"); // make sure this device has its cookie
  let last = 0;
  for (let i = 0; i < 6; i++) {
    last = (await st.request.post("/api/student/verify", { data: { examId: 9001, pin: "999999" } })).status();
  }
  expect(last).toBe(429);
  // even the right PIN is refused while blocked
  expect((await st.request.post("/api/student/verify", { data: { examId: 9001, pin: "111111" } })).status()).toBe(429);
});

test("import Arabic questions and a student list from CSV", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);
  // student list upload
  await ap.goto("/admin/#/lists");
  const listCsv = "﻿الاسم,رقم الطالب\nخالد محمود,3001\nRana Saleh,3002\n";
  await ap.setInputFiles("#up", { name: "صف 11.csv", mimeType: "text/csv", buffer: Buffer.from(listCsv) });
  await expect(ap.locator("#dlg")).toContainText("2 student(s) found");
  await expect(ap.locator("#dlg")).toContainText("خالد محمود");
  await ap.click("#dlg #s");
  await expect(ap.locator("tr", { hasText: "صف 11" })).toContainText("2");

  const ex = await createExam(admin, "علوم", { questions: [] });
  await ap.goto(`/admin/#/exam/${ex.id}`);
  const csv = [
    "نص السؤال,النوع,الخيار أ,الخيار ب,الخيار ج,الخيار د,الإجابة الصحيحة",
    "ما هو أكبر كوكب في المجموعة الشمسية؟,اختيار متعدد,المريخ,المشتري,الأرض,زحل,ب",
    "الشمس نجم.,صح أو خطأ,,,,,صح",
  ].join("\n");
  await ap.setInputFiles("#imp", { name: "q.csv", mimeType: "text/csv", buffer: Buffer.from("﻿" + csv) });
  await expect(ap.locator(".q-edit")).toHaveCount(2);
  await expect(ap.locator(".q-edit").nth(0).locator("[data-opt='1']")).toHaveValue("المشتري");
  await expect(ap.locator(".q-edit").nth(0).locator("[data-correct='1']")).toBeChecked();
  await expect(ap.locator(".q-edit").nth(1)).toContainText("True / False");
  await expect(ap.locator(".q-edit").nth(1).locator("[data-correct='0']")).toBeChecked();
  await ap.click("#saveq");
  await expect(ap.locator(".toast")).toHaveText("Questions saved");

  // Student sees the Arabic question right-to-left with صح / خطأ.
  await control(admin, ex.id, "start");
  const st = await newStudent(browser);
  await joinAs(st, "علوم", ex.pin, "Sara Ahmed");
  await startAnswering(st);
  await expect(st.locator("section.card")).toHaveAttribute("dir", "rtl");
  for (let i = 0; i < 2; i++) {
    const t = await st.locator(".qtext").innerText();
    if (t.includes("نجم")) await choose(st, "صح");
    else await choose(st, "المشتري");
    await expect(st.locator("#save")).toHaveText(/تم حفظ/);
    if (i === 0) await st.click("#next");
  }
  await st.click("#submit");
  await expect(st.getByText("تم تسليم اختبارك ✅")).toBeVisible();
  const r = await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json();
  expect(r.rows.find((x: any) => x.name === "Sara Ahmed").score).toBe(2);
  await control(admin, ex.id, "end");
});

test("exam linked to some lists only: other groups' students cannot join", async ({ browser }) => {
  const { ctx: admin } = await adminLogin(browser);
  const ex = await createExam(admin, "Group A only", { listIds: [9001] });
  const st = await newStudent(browser);
  const v = await (await st.request.post("/api/student/verify", { data: { examId: ex.id, pin: ex.pin } })).json();
  expect(v.students.every((s: any) => s.grp === "Grade 10 - A")).toBe(true);
  // a Grade 10 - B student id is refused even if sent directly
  const all = await (await st.request.post("/api/student/verify", { data: { examId: 9001, pin: "111111" } })).json();
  const bStudent = all.students.find((s: any) => s.grp === "Grade 10 - B");
  const r = await st.request.post("/api/student/join", { data: { examId: ex.id, pin: ex.pin, studentId: bStudent.id } });
  expect(r.status()).toBe(404);
  // single list → no group step
  await enterPin(st, "Group A only", ex.pin);
  await expect(st.locator(".group-btn")).toHaveCount(0);
  await expect(st.locator(".name-btn")).toHaveCount(5);

  // Link list B as well (allowed while idle) → group step appears.
  await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { listIds: [9001, 9002] } });
  const v2 = await (await st.request.post("/api/student/verify", { data: { examId: ex.id, pin: ex.pin } })).json();
  expect(v2.students.length).toBe(10);
  await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { enabled: false } });
});

test("review fixes: Enter in list filter, stale picked name, same student in two linked lists", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);

  // Enter in "Filter lists…" must not submit the New exam form.
  await ap.goto("/admin/#/exams");
  await ap.click("#new");
  await ap.fill("#dlg #t", "Filter test");
  await ap.fill("#dlg .list-filter", "10 - B");
  await ap.press("#dlg .list-filter", "Enter");
  await expect(ap.locator("#dlg")).toBeVisible();
  await expect(ap.locator("#dlg .list-checks label", { hasText: "Grade 10 - A" })).toBeHidden();
  await ap.locator("#dlg .list-checks label", { hasText: "Grade 10 - B" }).locator("input").check();
  await ap.click("#dlg button.primary");
  await expect(ap.locator("h1", { hasText: "Filter test" })).toBeVisible();
  const created = await (await admin.request.get(`/api/admin/exams/${Number(ap.url().split("/").pop())}`)).json();
  expect(created.exam.listIds).toEqual([9002]);

  // Student: pick a name from search, clear search → selection is dropped.
  const ex = await createExam(admin, "Picker test");
  const st = await newStudent(browser);
  await enterPin(st, "Picker test", ex.pin);
  await st.fill("#q", "Omar");
  await st.locator(".name-btn", { hasText: "Omar Yousef" }).click();
  await expect(st.locator("#join")).toBeEnabled();
  await st.fill("#q", "");
  await expect(st.locator(".group-btn")).toHaveCount(2);
  await expect(st.locator("#join")).toBeDisabled();

  // Same student (same ID) in two linked lists can only sit the exam once.
  const up = await admin.request.post("/api/admin/lists", { data: { name: "Make-up group", students: [{ name: "Omar Yousef", code: "2024005" }] } });
  const makeup = (await up.json()).id;
  const ex2 = await createExam(admin, "Twice test", { listIds: [9001, makeup] });
  const v = await (await st.request.post("/api/student/verify", { data: { examId: ex2.id, pin: ex2.pin } })).json();
  const [first, second] = v.students.filter((s: any) => s.code === "2024005");
  expect(first.grpId).not.toBe(second.grpId);
  expect((await st.request.post("/api/student/join", { data: { examId: ex2.id, pin: ex2.pin, studentId: first.id } })).ok()).toBeTruthy();
  const other = await newStudent(browser);
  const dup = await other.request.post("/api/student/join", { data: { examId: ex2.id, pin: ex2.pin, studentId: second.id } });
  expect(dup.status()).toBe(409);

  // A list whose students joined can't be unlinked; the admin is told so.
  const res = await admin.request.put(`/api/admin/exams/${ex2.id}`, { data: { listIds: [makeup] } });
  expect(res.status()).toBe(409);
  expect((await (await admin.request.get(`/api/admin/exams/${ex2.id}`)).json()).exam.listIds).toEqual([9001, makeup]);
  // clean up: free the names used here and hide the exams
  for (const id of [ex.id, ex2.id]) {
    await control(admin, id, "reset");
    await admin.request.put(`/api/admin/exams/${id}`, { data: { enabled: false } });
  }
});

test("question bank: each student gets their own random N questions, marked out of N", async ({ browser }) => {
  const { ctx: admin } = await adminLogin(browser);
  const bank = Array.from({ length: 10 }, (_, i) => ({
    type: "mcq", text: `Bank question ${i + 1}: pick Correct`, options: ["Wrong 1", "Correct", "Wrong 2"], correct: 1,
  }));
  const ex = await createExam(admin, "Bank exam", { questions: bank });

  // more than the bank → saving works, starting is refused
  await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { questionCount: 11 } });
  const refused = await admin.request.post(`/api/admin/exams/${ex.id}/control`, { data: { action: "start" } });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toContain("only 10");

  expect((await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { questionCount: 3 } })).ok()).toBeTruthy();
  const listed = (await (await admin.request.get("/api/admin/exams")).json()).exams.find((e: any) => e.id === ex.id);
  expect([listed.perStudent, listed.bankSize]).toEqual([3, 10]);
  await control(admin, ex.id, "start");

  const names = ["Ali Hassan", "Sara Ahmed", "Omar Yousef"];
  const sets: string[] = [];
  for (const name of names) {
    const st = await newStudent(browser);
    await joinAs(st, "Bank exam", ex.pin, name);
    await startAnswering(st);
    await expect(st.locator(".qnum")).toContainText("من 3");
    const q = await (await st.request.get("/api/student/questions")).json();
    expect(q.questions).toHaveLength(3);
    sets.push(q.questions.map((x: any) => x.id).sort().join(","));
    if (name === "Ali Hassan") {
      // answer all 3 correctly and submit → 3/3
      for (let i = 0; i < 3; i++) {
        await choose(st, "Correct");
        await expect(st.locator("#save")).toHaveText(/تم حفظ/);
        if (i < 2) await st.click("#next");
      }
      await st.click("#submit");
      await expect(st.getByText("تم تسليم اختبارك ✅")).toBeVisible();
    }
  }
  // three students all getting the identical 3-of-10 set by chance: ~1 in 14,400
  expect(new Set(sets).size).toBeGreaterThan(1);

  // count is locked once students joined
  expect((await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { questionCount: 5 } })).status()).toBe(409);

  const r = await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json();
  const ali = r.rows.find((x: any) => x.name === "Ali Hassan");
  expect([ali.score, ali.maxScore]).toEqual([3, 3]);
  expect(ali.answers.filter((a: string) => a === "-")).toHaveLength(7); // 7 bank questions not given
  expect(ali.answers.filter((a: string) => a === "B")).toHaveLength(3);
  await control(admin, ex.id, "end");
});

test("import questions in the M1–M4 format; options that refer to others keep their order", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);
  const ex = await createExam(admin, "أخلاق", { questions: [] });
  await ap.goto(`/admin/#/exam/${ex.id}`);
  const csv = [
    "question,type,Answer,M1,M2,M3,M4",
    "إذا تعذر على الإنسان الحديث بما هو خير فعليه أن ....,M,M1,الصمت,الإصرار على الكلام,المشاركة في الغيبة,إزعاج الآخرين",
    "قدوتنا الصالحة هم ..,M,M4,النبي محمد (ص).,الأئمة الطاهرين (ع).,أصحاب النبي (ص) الذين اقتدوا به.,جميع ما ذكر صحيح.",
    "إذا قمت بمعروف,M,M3,انجز عملك ولا تنتظر الشكر من أحد,اجعل عملك خالصا لله,1 و 2 صحيحتان,1 و 2 خاطئتان",
    "النظافة الشخصية من الأمور التي اهتم بها الإسلام,T/F,True,,,,",
    "الصدق يقود صاحبه إلى النار,T/F,False,,,,",
  ].join("\n");
  await ap.setInputFiles("#imp", { name: "akhlaq.csv", mimeType: "text/csv", buffer: Buffer.from("\uFEFF" + csv) });
  await expect(ap.locator(".q-edit")).toHaveCount(5);
  for (const [i, c] of [[0, 0], [1, 3], [2, 2], [3, 0], [4, 1]] as const)
    await expect(ap.locator(".q-edit").nth(i).locator(`[data-correct='${c}']`)).toBeChecked();
  await ap.click("#saveq");
  await expect(ap.locator(".toast")).toHaveText("Questions saved");

  await control(admin, ex.id, "start");
  const st = await newStudent(browser);
  await joinAs(st, "أخلاق", ex.pin, "Omar Yousef");
  await startAnswering(st);
  const correct: Record<string, string> = {
    "فعليه أن": "الصمت", "قدوتنا": "جميع ما ذكر صحيح.", "بمعروف": "1 و 2 صحيحتان", "النظافة": "صح", "الصدق": "خطأ",
  };
  for (let i = 0; i < 5; i++) {
    const t = await st.locator(".qtext").innerText();
    const opts = await st.locator(".opt .otext, .opt").allInnerTexts();
    if (t.includes("قدوتنا")) expect(opts.join("|")).toMatch(/النبي محمد[\s\S]*الأئمة[\s\S]*أصحاب[\s\S]*جميع ما ذكر/);
    if (t.includes("بمعروف")) expect(opts.join("|")).toMatch(/انجز[\s\S]*اجعل[\s\S]*صحيحتان[\s\S]*خاطئتان/);
    const key = Object.keys(correct).find((k) => t.includes(k))!;
    await st.locator(".opt", { hasText: correct[key] }).first().click();
    await expect(st.locator("#save")).toHaveText(/تم حفظ/);
    if (i < 4) await st.click("#next");
  }
  await st.click("#submit");
  await expect(st.getByText("تم تسليم اختبارك ✅")).toBeVisible();
  const r = await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json();
  expect(r.rows.find((x: any) => x.name === "Omar Yousef").score).toBe(5);
  await control(admin, ex.id, "end");
});

test("a new scoreboard screen is automatic: it shows started exams without any setup", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);
  const ex = await createExam(admin, "Auto Board Exam");
  const boardCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const board = await boardCtx.newPage();
  await board.goto("/board/");
  await board.fill("#reg-name", "Screen Auto");
  await board.click("#reg-form > button");

  await control(admin, ex.id, "start");
  await expect(board.locator(".col", { hasText: "Auto Board Exam" })).toBeVisible({ timeout: 10_000 });
  const st = await newStudent(browser);
  await joinAs(st, "Auto Board Exam", ex.pin, "فاطمة علي");
  await startAnswering(st);
  await answerAllCorrectAndSubmit(st);
  await control(admin, ex.id, "end");
  await expect(board.locator(".r", { hasText: "فاطمة علي" })).toContainText("2", { timeout: 10_000 });

  // Admin page: the new screen is on Automatic and the exam ticks are hidden.
  await ap.goto("/admin/#/screens");
  const card = ap.locator(".screen-card", { hasText: "Screen Auto" });
  await expect(card.locator("[data-mode]")).toHaveValue("auto");
  await expect(card.locator(".checks")).toBeHidden();
  // A layout with no exam ticked is refused.
  await card.locator("[data-mode]").selectOption("split");
  await card.locator(".checks input:checked").evaluateAll((els) => els.forEach((e) => ((e as HTMLInputElement).checked = false)));
  await card.locator("[data-save]").click();
  await expect(ap.locator(".toast")).toContainText("Tick at least one exam");

  // Switching the exam off after it ends keeps its results on the automatic screen…
  await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { enabled: false } });
  await board.waitForTimeout(4000);
  await expect(board.locator(".col", { hasText: "Auto Board Exam" })).toBeVisible();
  // …while unticking "Show" removes it.
  await admin.request.put(`/api/admin/exams/${ex.id}`, { data: { boardVisible: false } });
  await expect(board.locator(".col", { hasText: "Auto Board Exam" })).toHaveCount(0, { timeout: 10_000 });
});

test("reopen an ended exam for a student who missed it; duplicate an exam for a repeat", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);
  const ex = await createExam(admin, "Reopen Exam", { listIds: [9001] });
  await control(admin, ex.id, "start");
  const ali = await newStudent(browser);
  await joinAs(ali, "Reopen Exam", ex.pin, "Ali Hassan");
  await startAnswering(ali);
  await answerAllCorrectAndSubmit(ali);
  await control(admin, ex.id, "end");

  // Admin reopens it from the exam page.
  await ap.goto(`/admin/#/exam/${ex.id}`);
  await ap.locator("#ctl [data-a='reopen']").click();
  await expect(ap.locator(".toast")).toHaveText("Exam reopened – students can join");
  await expect(ap.locator("#ctl [data-a='start']")).toBeVisible();

  // The absent student can now join, waits, then gets the full time after Start.
  const sara = await newStudent(browser);
  await joinAs(sara, "Reopen Exam", ex.pin, "Sara Ahmed");
  await expect(sara.getByText("أنت في غرفة الانتظار")).toBeVisible();
  // The student who already submitted cannot join again.
  const ali2 = await newStudent(browser);
  await enterPin(ali2, "Reopen Exam", ex.pin);
  await expect(ali2.locator(".name-btn", { hasText: "Ali Hassan" })).toHaveCount(0);
  await control(admin, ex.id, "start");
  await startAnswering(sara);
  await answerAllCorrectAndSubmit(sara);

  const r = await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json();
  const sub = r.rows.filter((x: any) => x.status === "submitted").map((x: any) => [x.name, x.score]).sort();
  expect(sub).toEqual([["Ali Hassan", 2], ["Sara Ahmed", 2]]);
  await control(admin, ex.id, "end");

  // Duplicate: same questions and lists, new PIN, switched off, not started.
  await ap.goto(`/admin/#/exam/${ex.id}`);
  await ap.click("#dup");
  await expect(ap).toHaveURL(/#\/exam\/\d+$/);
  await expect(ap).not.toHaveURL(new RegExp(`#/exam/${ex.id}$`));
  const copyId = Number(ap.url().split("/").pop());
  const d = await (await admin.request.get(`/api/admin/exams/${copyId}`)).json();
  expect(d.exam.title).toBe("Reopen Exam (copy)");
  expect(d.exam.state).toBe("idle");
  expect(d.exam.enabled).toBeFalsy();
  expect(d.exam.pin).not.toBe(ex.pin);
  expect(d.exam.listIds).toEqual([9001]);
  expect(d.questions.map((q: any) => q.text)).toEqual(["Reopen Exam Q1: pick Correct", "Reopen Exam Q2: this is true"]);
  expect(d.locked).toBe(false);
});

test("students can enlarge the question text, and the size is remembered", async ({ browser }) => {
  const { ctx: admin } = await adminLogin(browser);
  const ex = await createExam(admin, "Zoom Exam", { listIds: [9002] });
  await control(admin, ex.id, "start");
  const st = await newStudent(browser);
  await joinAs(st, "Zoom Exam", ex.pin, "Hana Khalil");
  await startAnswering(st);

  const size = () => st.locator(".qtext").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const before = await size();
  await st.click("#zin");
  await st.click("#zin");
  expect(await size()).toBeGreaterThan(before * 1.25);
  await st.click("#zout");
  const mid = await size();
  expect(mid).toBeLessThan(before * 1.25);
  expect(mid).toBeGreaterThan(before);
  // Changing the size raises no warning.
  const mon = await (await admin.request.get(`/api/admin/exams/${ex.id}/monitor`)).json();
  expect(mon.students.find((s: any) => s.name === "Hana Khalil").violations).toBe(0);
  // Remembered after a reload.
  await st.reload();
  await startAnswering(st);
  expect(await size()).toBeCloseTo(mid, 1);
  await control(admin, ex.id, "end");
});

test("installable app: manifest, icons, service worker, offline screen that recovers by itself", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.goto("/");

  // Manifests and icons for the three apps.
  for (const [path, start] of [["/manifest.webmanifest", "/"], ["/admin/manifest.webmanifest", "/admin/"], ["/board/manifest.webmanifest", "/board/"]]) {
    const r = await ctx.request.get(path);
    expect(r.headers()["content-type"]).toContain("application/manifest+json");
    const m = await r.json();
    expect(m.start_url).toBe(start);
    for (const icon of m.icons) {
      const ir = await ctx.request.get(icon.src);
      expect(ir.headers()["content-type"]).toBe("image/png");
      expect((await ir.body()).subarray(1, 4).toString()).toBe("PNG");
    }
  }
  expect(await page.locator('link[rel="manifest"]').getAttribute("href")).toBe("/manifest.webmanifest");

  // Service worker takes control.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  // Offline: the page still opens, with a clear message instead of "loading".
  await ctx.setOffline(true);
  await page.reload();
  await expect(page.getByText("لا يوجد اتصال بالإنترنت")).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#net")).toBeVisible();
  // API calls are never answered from the cache.
  expect(await page.evaluate(() => fetch("/api/student/state").then(() => "answered", () => "failed"))).toBe("failed");

  // Back online: it recovers without a reload.
  await ctx.setOffline(false);
  await expect(page.getByText("لا يوجد اتصال بالإنترنت")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator("#net")).toBeHidden();
  await ctx.close();
});

test("admin users: add, log in as them, set their password, remove; you can't remove yourself", async ({ browser }) => {
  const { ctx, page } = await adminLogin(browser);
  await page.goto("/admin/#/settings");
  await expect(page.locator("#arows")).toContainText("admin");
  await expect(page.locator("#arows tr", { hasText: "admin" })).toContainText("You");

  // add an admin from the Settings page
  await page.fill("#au", "proctor1");
  await page.fill("#ap", "proctor-pass-1");
  await page.click("#af button");
  await expect(page.locator(".toast")).toHaveText("Admin added");
  const row = page.locator("#arows tr", { hasText: "proctor1" });
  await expect(row).toBeVisible();

  // same name in other letter case, short password, bad username
  await page.fill("#au", "PROCTOR1");
  await page.fill("#ap", "another-pass");
  await page.click("#af button");
  await expect(page.locator("#aerr")).toHaveText("That username is already taken");
  expect((await ctx.request.post("/api/admin/admins", { data: { username: "x y z", password: "long-enough" } })).status()).toBe(400);
  expect((await ctx.request.post("/api/admin/admins", { data: { username: "proctor2", password: "short" } })).status()).toBe(400);

  // the new admin can log in and use the admin pages, but can't remove themselves
  const p1 = await browser.newContext();
  expect((await p1.request.post("/api/admin/login", { data: { username: "proctor1", password: "proctor-pass-1" } })).ok()).toBeTruthy();
  expect((await p1.request.get("/api/admin/exams")).ok()).toBeTruthy();
  const list = await (await p1.request.get("/api/admin/admins")).json();
  const me = list.find((a: any) => a.you);
  expect(me.username).toBe("proctor1");
  expect((await p1.request.delete(`/api/admin/admins/${me.id}`)).status()).toBe(400);
  await expect(row).toContainText("Signed out");
  await page.reload();
  await expect(page.locator("#arows tr", { hasText: "proctor1" })).toContainText("Signed in");

  // setting their password signs them out; the new password works
  page.removeAllListeners("dialog");
  page.on("dialog", (d) => d.accept(d.type() === "prompt" ? "new-proctor-pass" : undefined));
  await page.locator("#arows tr", { hasText: "proctor1" }).getByRole("button", { name: "Set password" }).click();
  await expect(page.locator(".toast")).toHaveText("Password set");
  expect((await p1.request.get("/api/admin/me")).status()).toBe(401);
  expect((await p1.request.post("/api/admin/login", { data: { username: "proctor1", password: "proctor-pass-1" } })).status()).toBe(401);
  expect((await p1.request.post("/api/admin/login", { data: { username: "proctor1", password: "new-proctor-pass" } })).ok()).toBeTruthy();

  // removing them signs them out and they can't log in again
  await page.locator("#arows tr", { hasText: "proctor1" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".toast")).toHaveText("Admin removed");
  await expect(page.locator("#arows")).not.toContainText("proctor1");
  expect((await p1.request.get("/api/admin/me")).status()).toBe(401);
  expect((await p1.request.post("/api/admin/login", { data: { username: "proctor1", password: "new-proctor-pass" } })).status()).toBe(401);
  await p1.close();
  await ctx.close();
});

test("editing a student list doesn't change an exam that ended (rename, edit, remove, add)", async ({ browser }) => {
  const { ctx: admin, page: ap } = await adminLogin(browser);
  const mk = await admin.request.post("/api/admin/lists", {
    data: { name: "Edit test", students: [{ name: "Zaid One", code: "5001" }, { name: "Zaid Two", code: "5002" }, { name: "Zaid Three", code: "5003" }] },
  });
  const { id: listId } = await mk.json();
  const ex = await createExam(admin, "List edit A", { listIds: [listId] });
  await control(admin, ex.id, "start");
  const st = await newStudent(browser);
  await joinAs(st, "List edit A", ex.pin, "Zaid One");
  await startAnswering(st);
  await answerAllCorrectAndSubmit(st);
  await control(admin, ex.id, "end");
  const before = (await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json()).rows;
  expect(before.map((r: any) => [r.name, r.group, r.status])).toEqual([
    ["Zaid One", "Edit test", "submitted"], ["Zaid Two", "Edit test", "absent"], ["Zaid Three", "Edit test", "absent"],
  ]);

  // Edit in the UI: rename the list and a student, remove the one who sat and one who was absent,
  // and paste a new student with an Arabic comma before the ID.
  await ap.goto("/admin/#/lists");
  await ap.locator("tr", { hasText: "Edit test" }).getByRole("button", { name: "Edit" }).click();
  await ap.fill("#ln", "Edit test renamed");
  await ap.locator('#lrows input[data-k="name"]').nth(2).fill("Zaid Three edited");
  await ap.locator("#lrows [data-rm]").nth(1).click(); // Zaid Two
  await ap.locator("#lrows [data-rm]").nth(0).click(); // Zaid One (sat the exam)
  await ap.locator("details summary").click();
  await ap.fill("#lpaste", "Zaid Four، 5004");
  await ap.click("#lpasteadd");
  await ap.click("#dlg #s");
  await expect(ap.locator("tr", { hasText: "Edit test renamed" })).toBeVisible();
  const list = await (await admin.request.get(`/api/admin/lists/${listId}`)).json();
  expect(list.students.map((s: any) => [s.name, s.code])).toEqual([["Zaid Three edited", "5003"], ["Zaid Four", "5004"]]);

  // The ended exam's results are exactly as before.
  const after = (await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json()).rows;
  expect(after).toEqual(before);

  // Reopened, it uses the list as it is now (the student who sat is kept).
  await control(admin, ex.id, "reopen");
  const reopened = (await (await admin.request.get(`/api/admin/exams/${ex.id}/results`)).json()).rows;
  expect(reopened.map((r: any) => [r.name, r.status]).sort()).toEqual(
    [["Zaid Four", "absent"], ["Zaid One", "submitted"], ["Zaid Three edited", "absent"]]
  );
  await admin.close();
  await st.context().close();
});

test("a student removed from the list mid-exam keeps their attempt and can resume; a list can be emptied", async ({ browser }) => {
  const { ctx: admin } = await adminLogin(browser);
  const { id: listId } = await (await admin.request.post("/api/admin/lists", {
    data: { name: "Remove test", students: [{ name: "Rami First", code: "6001" }, { name: "Rami Second", code: "6002" }] },
  })).json();
  const ex = await createExam(admin, "List edit B", { listIds: [listId] });
  await control(admin, ex.id, "start");
  const st = await newStudent(browser);
  await joinAs(st, "List edit B", ex.pin, "Rami First");
  await startAnswering(st);
  const { students } = await (await admin.request.get(`/api/admin/lists/${listId}`)).json();
  const rami = students.find((s: any) => s.name === "Rami First");

  // Remove everyone (the list may end up empty).
  const r = await admin.request.put(`/api/admin/lists/${listId}`, { data: { name: "Remove test", students: [] } });
  expect(r.ok(), await r.text()).toBeTruthy();
  expect((await (await admin.request.get(`/api/admin/lists/${listId}`)).json()).students).toEqual([]);

  // The student's own device still resumes through join, and the others can no longer pick a name.
  const again = await st.request.post("/api/student/join", { data: { examId: ex.id, pin: ex.pin, studentId: rami.id } });
  expect(await again.json()).toMatchObject({ ok: true, resumed: true });
  const other = await newStudent(browser);
  const v = await other.request.post("/api/student/verify", { data: { examId: ex.id, pin: ex.pin } });
  expect(v.status()).toBe(409); // no names left to join with

  await st.reload();
  await startAnswering(st).catch(() => {}); // the fullscreen gate may show again after a reload
  await answerAllCorrectAndSubmit(st);
  const mon = await (await admin.request.get(`/api/admin/exams/${ex.id}/monitor`)).json();
  expect(mon.students.map((s: any) => [s.name, s.group, s.status])).toEqual([["Rami First", "Remove test", "submitted"]]);
  await admin.close();
  await st.context().close();
  await other.context().close();
});
