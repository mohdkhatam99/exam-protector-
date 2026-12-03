import { Browser, BrowserContext, Page, expect } from "@playwright/test";

export async function adminLogin(browser: Browser): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept());
  await page.goto("/admin/");
  await page.fill("#u", "admin");
  await page.fill("#p", "admin");
  await page.click("#login-form button");
  await expect(page.locator("#nav")).toBeVisible();
  return { ctx, page };
}

/** Create an exam through the API of a logged-in admin context. */
export async function createExam(
  ctx: BrowserContext,
  title: string,
  opts: { durationMin?: number; listIds?: number[]; questions?: any[] } = {}
): Promise<{ id: number; pin: string }> {
  const r = await ctx.request.post("/api/admin/exams", {
    data: { title, durationMin: opts.durationMin ?? 10, listIds: opts.listIds ?? [9001, 9002] },
  });
  expect(r.ok()).toBeTruthy();
  const { id } = await r.json();
  const qs = opts.questions ?? [
    { type: "mcq", text: `${title} Q1: pick Correct`, options: ["Wrong 1", "Correct", "Wrong 2"], correct: 1 },
    { type: "tf", text: `${title} Q2: this is true`, options: ["True", "False"], correct: 0 },
  ];
  expect((await ctx.request.put(`/api/admin/exams/${id}/questions`, { data: { questions: qs } })).ok()).toBeTruthy();
  expect((await ctx.request.put(`/api/admin/exams/${id}`, { data: { enabled: true } })).ok()).toBeTruthy();
  const detail = await (await ctx.request.get(`/api/admin/exams/${id}`)).json();
  return { id, pin: detail.exam.pin };
}

export async function control(ctx: BrowserContext, id: number, action: string) {
  const r = await ctx.request.post(`/api/admin/exams/${id}/control`, { data: { action } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

export async function newStudent(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: false });
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept());
  await page.goto("/");
  return page;
}

export async function enterPin(page: Page, examTitle: string, pin: string) {
  await page.locator(".exam-card", { hasText: examTitle }).click();
  await page.fill("#pin", pin);
  await page.click("#go");
}

/** Join by searching for the name (works with or without groups). */
export async function joinAs(page: Page, examTitle: string, pin: string, name: string) {
  await enterPin(page, examTitle, pin);
  await page.fill("#q", name);
  await page.locator(".name-btn", { hasText: name }).click();
  await page.click("#join");
}

/** Pass the fullscreen gate once the exam is running. */
export async function startAnswering(page: Page) {
  await page.locator("#start").click({ timeout: 15_000 });
  await expect(page.locator(".qtext")).toBeVisible();
}

/** Answer the current question by clicking the option with this text. */
export async function choose(page: Page, optionText: string) {
  await page.locator(".opt", { hasText: optionText }).click();
}

/** Answer every question of a helper-created exam correctly, then submit. */
export async function answerAllCorrectAndSubmit(page: Page) {
  const total = await page.locator(".qnum").innerText().then((t) => Number(t.match(/of (\d+)/)![1]));
  for (let i = 0; i < total; i++) {
    const text = await page.locator(".qtext").innerText();
    if (text.includes("pick Correct")) await choose(page, "Correct");
    else await choose(page, "True");
    await expect(page.locator("#save")).toHaveText(/saved/);
    if (i < total - 1) await page.click("#next");
  }
  await page.click("#submit");
  await expect(page.getByText("Your exam has been submitted ✅")).toBeVisible();
}

/** Fake a tab switch (headless browsers have no real tabs to switch to). */
export async function simulateTabSwitch(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  });
}
