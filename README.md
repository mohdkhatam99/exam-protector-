# Exam Protector

Multiple-choice exams inside a physical exam hall. Students use their own phones or laptops, a proctor is in the hall, and a scoreboard monitor stands outside.

Built on **Cloudflare Workers + D1** with a plain HTML/CSS/JS frontend.

| URL | Who | What |
|---|---|---|
| `/` | Students | Pick exam → PIN → group → name → waiting room → exam |
| `/admin` | Proctor / admin | Exams, questions, student lists, live monitor, results, scoreboard control |
| `/board` | Monitor outside the hall | Live "Name – mark" list of submitted students |

The student site is in **Arabic** (right-to-left, Arabic messages and errors). The admin pages and scoreboard are in English. Names, questions and options can be in Arabic or English. An Arabic question is shown right-to-left, with option letters أ ب ج د and True/False shown as صح / خطأ.

---

## 1. Local setup

You need Node.js 20+.

```bash
npm install
cp .dev.vars.example .dev.vars      # sets ADMIN_PASSWORD for local dev (demo: admin)
npm run db:reset                    # create local D1 database + demo data
npm run dev                         # http://localhost:8787
```

- Student site: http://localhost:8787/
- Admin: http://localhost:8787/admin (username `admin`, password `admin`)
- Scoreboard: http://localhost:8787/board

### Demo data (`scripts/seed.sql`)
- Two student lists: **Grade 10 - A** and **Grade 10 - B** (Latin and Arabic names)
- **Physics**: PIN `111111`, 20 min, bank of 8 questions, **5 random per student**, linked to both lists
- **Math**: PIN `222222`, 15 min, 6 questions, linked to both lists
- Scoreboard screen **Screen A**, split view of both exams

## 2. Deploy to Cloudflare

```bash
npx wrangler login
npx wrangler d1 create exam-protector
```
Copy the `database_id` it prints into `wrangler.jsonc`. Then:

```bash
npm run db:migrate:remote           # create tables
npm run db:seed:remote              # optional: demo data
npx wrangler secret put ADMIN_PASSWORD
npm run deploy
```

The app is then live at `https://exam-protector.<your-subdomain>.workers.dev`.

The files in `public/` are bundled into the Worker by `scripts/embed-static.mjs`, which wrangler runs automatically before `dev` and `deploy`. There is no separate static-asset upload. That upload fails behind proxies that rewrite the `Authorization` header.

**Using your own domain:** in the Cloudflare dashboard go to Workers & Pages → exam-protector → Settings → Domains & Routes → Add → Custom domain, for example `exam.yourschool.com`. The domain must be on Cloudflare DNS.

## 3. Admin password

- The admin account is created **on the first login**, from `ADMIN_USERNAME` (in `wrangler.jsonc` → `vars`, default `admin`) and the `ADMIN_PASSWORD` secret.
- After that the password lives (hashed, PBKDF2-SHA256) in the database. Change it from **Admin → Settings**. Changing it signs out other sessions.
- The demo password `admin` is for testing only. Change it before a real exam.
- Forgot the password? Delete the admin row, then log in with the secret again:
  ```bash
  npx wrangler d1 execute exam-protector --remote --command "DELETE FROM admins"
  npx wrangler secret put ADMIN_PASSWORD
  ```

## 4. CSV / Excel templates

Both `.csv` (UTF-8) and `.xlsx` are accepted. Templates can be downloaded from the admin pages.

**Student list** (`public/templates/students_template.csv`):

| name | student_id |
|---|---|
| Ali Hassan | 2024001 |
| محمد خالد | 2024003 |

`student_id` is optional. Arabic headers (`الاسم`, `رقم الطالب`) also work. **Upload one list per group** (e.g. "Grade 10 - A", "Grade 10 - B"). When you create an exam you tick every list that sits it. Students then pick their group first, then their name.

**Questions** (`public/templates/questions_template.csv`): one row per question.

| question | type | Answer | M1 | M2 | M3 | M4 |
|---|---|---|---|---|---|---|
| ما هي عاصمة الأردن؟ | M | M2 | إربد | عمّان | الزرقاء | العقبة |
| الماء يغلي عند 100 درجة مئوية عند مستوى سطح البحر. | T/F | True | | | | |
| من صفات المؤمن: | M | M4 | الصدق | الأمانة | حسن الخلق | كل ما ذكر صحيح |

- `type`: `M` = multiple choice (2–6 options in `M1`…`M6`), `T/F` = true/false (leave M columns empty).
- `Answer`: for `M`, the column of the correct option (`M1`…`M6`). For `T/F`: `True` or `False` (`صح`/`خطأ` also work).
- **Option order:** options are shuffled per student, except when an option refers to the others (“كل ما ذكر صحيح”, “جميع ما ذكر”, “1 و 2 صحيحتان”, “أ و ب”, “all of the above”). Those questions keep the order you wrote.
- The older format also still works: `option_a`…`option_f` + `correct` (A–F / أ–و), types `mcq`/`tf`, and Arabic headers.
- Import can **replace** the current questions or **append** to them. Click **Save questions** afterwards.

### Question bank (random questions per student)
The questions you upload to an exam are its **question bank**. In the exam's **Settings**, set **Questions per student**:
- Empty: every student gets all questions, in a shuffled order.
- A number, e.g. 20 from a bank of 60: each student gets **their own random 20**, a different set per student, so neighbours rarely share questions. Marks are out of 20.

The exam can't start if the number is bigger than the bank. The number is locked once students have joined, unless you reset the exam. In the Excel export, a question a student was not given shows as `-`; a question given but left unanswered is empty.

## 5. Typical setup: 6 grades × 3 exam days

1. Upload one student list per group of each grade.
2. Create the 18 exams in advance (e.g. "Grade 10 – Physics – Day 1"), each linked to all the group lists of its grade.
3. On each exam day, switch **on** only that day's exams (the "Visible to students" switch). Everything else stays hidden from students.
4. Each exam has its own PIN, name locks, timer and results. A student who sat an exam on Day 1 can join the next exam on Day 2.
5. The scoreboard split view fits up to 4 exams. For 6 grades, use two screens or the "rotate" layout.

## 6. Exam-day checklist (proctor)

**The day before**
- [ ] All of the day's exams have their questions and the correct student lists ticked.
- [ ] The Wi-Fi in the hall works and reaches the site from a phone.
- [ ] Monitor(s) outside: open `/board` in a browser, register "Screen A", press **fullscreen**.
- [ ] Admin → Scoreboard: a new screen is on **Automatic**: every exam with “Show” ticked that is in progress, or finished with results (still switched on, or ended in the last 12 hours). Or pick a layout and tick exams, or "Blank – Results coming soon".

**Before students arrive**
- [ ] Admin → Exams: switch **on** only today's exams. Check PINs (regenerate if a PIN leaked).
- [ ] Open **Overview** on the proctor laptop.

**Students entering**
- [ ] Students open the site, tap their exam, enter the PIN you write on the board, pick group → name.
- [ ] Watch the **Live monitor**: "joined" should match the students in the room. A wrong name taken? Use **Reset** on that student.
- [ ] Remind students: phones on charge, do not switch apps, and the exam goes fullscreen.

**Start**
- [ ] Press **Start** (or **Start all** on Overview). Students press "Enter fullscreen & start".
- [ ] Watch the alert feed. A student is locked after 3 tab or app switches. Check on them, then **Unlock** if appropriate.
- [ ] Need more time for one student (late, technical issue)? Use **+ Time**.
- [ ] Emergency (fire alarm, power cut)? Press **Pause**, which stops every clock. Press **Resume** after.

**End**
- [ ] Exams auto-submit when time runs out. Press **End** to finish early for everyone.
- [ ] **Results → Excel** to download marks, per-question answers and the answer key.
- [ ] Switch the exam **off** so it disappears from the student site.

**After the exam: a student missed it, or a repeat**
- **Reopen** (on an ended exam): it goes back to the waiting room with the same PIN. Marks already submitted are kept and those students can't rejoin. Students who haven't sat it join; press **Start** and they get the full time. To let one student retake, **Reset** that student in the Live monitor first.
- **Duplicate exam** (exam page → bottom): a new exam with the same questions, lists and settings and a new PIN, switched off. Use it for a full repeat sitting, so the first sitting's results stay separate.

## 7. How it works

- **Timer** is server-side. Every request checks the time left, so changing the phone clock does nothing. Late answers are rejected; expired attempts are auto-graded and submitted.
- **Correct answers never reach the browser.** Grading happens only on the server. Question order and option order are shuffled per student.
- **Name lock**: a database unique key (exam + student). Each device gets an HttpOnly cookie, and a device can be in only one active exam. Only the admin can free a name (**Reset**).
- **Text size**: students can enlarge the question and options with the **أ− / أ+** buttons (remembered on the device). Pinch-zoom and browser zoom also work, and none of these count as a violation.
- **Installable app (PWA)**: the student site, the admin and the scoreboard can each be installed ("Install app" / "Add to Home screen"). The student home screen shows a "تثبيت التطبيق" button where the browser supports it, and an "Add to Home screen" hint on iPhone. The service worker always loads the newest version when online and falls back to the saved page when offline. It never stores exam data (`/api/*`) or the admin pages. The scoreboard app opens full screen in landscape.
- **Theme**: colors and logo of التعليم الديني – كرزكان (forest green #2C3F34, cream #FCF1E3, earth #B7A698, burnt wood #2D2B28), with a dark mode. Logo files are in `public/brand/` and app icons in `public/icons/`.
- **Autosave**: every answer is saved immediately. If the connection drops, unsent answers are kept on the phone and sent when it returns. Rejoining on the same device resumes the attempt.
- **Anti-cheating (browser level)**: fullscreen is required. Leaving fullscreen or switching tab or app triggers a warning overlay and an alert to the admin, and the 3rd time locks the student. Copy, paste, cut, right-click and common shortcuts are blocked and logged.
  - iPhone Safari cannot do fullscreen for web pages. On iPhones, tab and app switches are still detected.
  - Browser protections are deterrents. They cannot stop a second device, so the proctor in the room remains the main control.
- **PIN brute force**: 5 wrong PINs per device per 5 min, and 150 per IP (a whole hall usually shares one IP).
- **Live updates** use polling: students every 3–8 s, admin and board every 2.5–3 s.

### Cloudflare free plan limits
The Workers free plan allows 100,000 requests/day. A rough estimate is **students × exam minutes × 8** requests. For example, 150 students × 60 min ≈ 72,000. Several large grades on the same day can exceed this, so for real exam days use **Workers Paid ($5/month)**. No code changes are needed.

## 8. Project layout

```
migrations/          D1 schema (0001_init … 0004_screen_auto)
scripts/seed.sql     demo data
src/index.ts         router (site files + /api/*)
src/static.ts        serves public/ files bundled into src/static.gen.ts (generated, gitignored)
scripts/embed-static.mjs  builds src/static.gen.ts from public/
src/lib/             util (crypto, cookies, rate limit), exam (timer, grading, sweeping)
src/routes/          student.ts, admin.ts, board.ts
public/              student site (index.html, student.js), admin/, board/, templates/, vendor/xlsx
tests/unit/          vitest: timer, helpers, validation
tests/e2e/           Playwright: full flows
```

## 9. Tests

```bash
npm run typecheck
npm test              # unit tests
npm run test:e2e      # end-to-end (starts its own wrangler dev on :8788 with a fresh DB)
```

The end-to-end tests cover:
- create exam → enable → join with PIN → pick group and name → answer → refresh mid-exam → submit → name and mark appear on the board
- two exams at once; wrong PIN; another exam's PIN; name already taken; one device in one exam only
- tab-switch alert → 3 violations → lock → unlock → reset
- auto-submit on timeout and rejection of late answers
- the "No exam available" screen updating without a refresh
- PIN rate limiting
- Arabic CSV import of questions and student lists; the RTL exam screen
- importing the M1–M4 question format, and options like “كل ما ذكر” / “1 و 2” keeping their order
- exams linked to some lists only
- question bank: each student gets their own random N questions, marked out of N
- a new scoreboard screen shows started exams automatically
- reopening an ended exam for an absent student; duplicating an exam
- the أ− / أ+ text size buttons
- the installable app: manifests, icons, service worker, and the offline screen
