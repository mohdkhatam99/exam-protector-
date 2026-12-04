# Exam Protector

Multiple-choice exams inside a physical exam hall. Students use their own phones or laptops, a proctor is in the hall, and a scoreboard monitor stands outside.

Built on **Node.js + PostgreSQL**, shipped as one Docker container, with a plain HTML/CSS/JS frontend.

| URL | Who | What |
|---|---|---|
| `/` | Students | Pick exam → PIN → group → name → waiting room → exam |
| `/admin` | Proctor / admin | Exams, questions, student lists, live monitor, results, scoreboard control |
| `/board` | Monitor outside the hall | Live "Name – mark" list of submitted students |

The student site is in **Arabic** (right-to-left, Arabic messages and errors). The admin pages and scoreboard are in English. Names, questions and options can be in Arabic or English. An Arabic question is shown right-to-left, with option letters أ ب ج د and True/False shown as صح / خطأ.

---

## 1. Deploy: Docker container + your PostgreSQL

The stack is two pieces: this **web-server container**, and your **existing PostgreSQL server**. Students reach the container through a tunnel (e.g. Cloudflare Tunnel) or a reverse proxy.

### 1.1 Prepare PostgreSQL (once)
On the PostgreSQL server, as a superuser:
```sql
CREATE ROLE exam LOGIN PASSWORD 'a-long-random-password';
CREATE DATABASE exam OWNER exam;
```
- The app creates and updates its own tables when it starts (`migrations/*.sql`, tracked in `schema_migrations`). No manual schema step.
- If PostgreSQL is on the **same Linux machine** as Docker: in `postgresql.conf` set `listen_addresses` to include the Docker bridge (e.g. `'localhost,172.17.0.1'`), and in `pg_hba.conf` allow the Docker networks, e.g. `host exam exam 172.16.0.0/12 scram-sha-256`. Reload PostgreSQL. Use `host.docker.internal` as the host in `DATABASE_URL`.
- If it is on **another machine**: allow this machine's IP in `pg_hba.conf` and open port 5432 between them only.
- `max_connections` (default 100) must be above `PG_POOL_MAX` (default 20).

### 1.2 Configure and start the container
```bash
cp .env.example .env        # then edit: DATABASE_URL, PUBLIC_URL, ADMIN_PASSWORD
docker compose up -d --build
docker compose logs -f app  # "migration: applying 001_init.sql" then "listening"
curl http://127.0.0.1:8080/healthz   # → ok
```
The container listens on `127.0.0.1:8080` of the host only. Nothing is exposed to the network until you put the tunnel in front.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | `postgres://user:password@host:5432/db`. Add `?sslmode=require` if your server needs TLS. |
| `PUBLIC_URL` | The exact address students use, e.g. `https://exam.yourschool.com`. **Required behind a tunnel.** The server uses it to check that requests come from your own site and to mark cookies `Secure`. |
| `TRUST_PROXY` | `1` when a tunnel/proxy is in front: the client IP is read from `CF-Connecting-IP` / `X-Forwarded-For` (used for rate limits). |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Create the first admin on the first login (only while there is no admin yet). |
| `PG_POOL_MAX` | Database connections (default 20). |
| `APP_PORT` | Host port (default 8080). |
| `SEED_DEMO` | `1` loads the demo exams and lists on the first start of an empty database. Keep `0` in production. |

### 1.3 Tunnel
- **Cloudflare Tunnel** (no open ports on your router): in Cloudflare Zero Trust → Networks → Tunnels, create a tunnel and add a public hostname, e.g. `exam.yourschool.com`.
  - Run it as part of this stack: put the token in `.env` as `TUNNEL_TOKEN` and start `docker compose --profile tunnel up -d`. Point the hostname's service at `http://app:8080`.
  - Or run `cloudflared` on the host and point it at `http://localhost:8080`.
- **nginx / Caddy** instead: proxy to `http://127.0.0.1:8080` and pass `Host` and `X-Forwarded-For`.
- Either way, set `PUBLIC_URL` to the public https address and `TRUST_PROXY=1`.

### 1.4 Updating
```bash
git pull
docker compose up -d --build
```
New migrations run automatically on start. Don't update during an exam: a restart takes a few seconds, and students' unsent answers are kept on their phones and sent again, but avoid it anyway.

### 1.5 Backups
The only data is in PostgreSQL. Back it up daily, and right after each exam day:
```bash
pg_dump -Fc -h <db-host> -U exam exam > exam-$(date +%F).dump
# restore into an empty database:
pg_restore -h <db-host> -U exam -d exam --clean exam-2026-12-04.dump
```

### 1.6 Capacity (200 students a day)
`npm run loadtest -- <url> 200 1` simulates 200 students joining within 30 s, answering 20 questions each at about one answer per second, and polling, while the admin monitor and a scoreboard poll. On a small test machine against PostgreSQL 16, that is 5,819 requests in about a minute with **no errors**. Latency: p95 ≤ 12 ms and p99 ≤ 13 ms on every endpoint; the slowest single request took 77 ms. Real students answer far more slowly than this, so the real load is a fraction of it.
- Run it once on your own server before the first exam day (it creates a "Load test …" exam and list; delete them afterwards).
- There are no request quotas any more (the old Cloudflare 100,000/day free limit is gone).
- Hall Wi-Fi is usually the real limit: 200 phones on one access point is too many. Plan on 30–50 phones per access point.

## 2. Local development
You need Node.js 22+ and a PostgreSQL you can create databases on.
```bash
npm install
createdb exam_dev
DATABASE_URL=postgres://localhost/exam_dev SEED_DEMO=1 ADMIN_PASSWORD=admin npm run dev   # http://localhost:8080
```
- Student site: http://localhost:8080/
- Admin: http://localhost:8080/admin (username `admin`, password `admin`)
- Scoreboard: http://localhost:8080/board

### Demo data (`scripts/seed.sql`, loaded with `SEED_DEMO=1`)
- Two student lists: **Grade 10 - A** and **Grade 10 - B** (Latin and Arabic names)
- **Physics**: PIN `111111`, 20 min, bank of 8 questions, **5 random per student**, linked to both lists
- **Math**: PIN `222222`, 15 min, 6 questions, linked to both lists
- Scoreboard screen **Screen A**, split view of both exams

## 3. Admin password

- The admin account is created **on the first login**, from `ADMIN_USERNAME` (default `admin`) and `ADMIN_PASSWORD`.
- After that the password lives (hashed, PBKDF2-SHA256) in the database. Change it from **Admin → Settings**. Changing it signs out other sessions.
- The demo password `admin` is for testing only. Change it before a real exam.
- **More admins**: Admin → Settings → **Admin users**. Any admin can add another admin (username + password), set another admin's password (this signs them out), or remove one. Every admin has the same rights. You can't remove your own account, so at least one admin always remains.
- One admin forgot their password? Another admin sets a new one for them in **Admin users**.
- All admins locked out? Delete the admin rows, set a new `ADMIN_PASSWORD` in `.env`, restart, and log in:
  ```bash
  psql "$DATABASE_URL" -c "DELETE FROM admins"
  docker compose up -d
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

## 8. Project layout

```
migrations/          PostgreSQL schema, applied automatically on start
scripts/seed.sql     demo data
src/server.ts        Node HTTP server: config, migrations, cleanup, health check
src/index.ts         router (site files + /api/*)
src/lib/db.ts        PostgreSQL access (pooled; transactions with per-exam locks)
src/static.ts        serves public/ files bundled into src/static.gen.ts (generated, gitignored)
scripts/loadtest.mjs simulate N students on a running server
Dockerfile, docker-compose.yml, .env.example   container deployment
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
npm run test:e2e      # end-to-end: needs a local PostgreSQL (user exam/exam, may create databases);
                      # recreates database exam_e2e and starts the server on :8788
```

The end-to-end tests cover:
- create exam → enable → join with PIN → pick group and name → answer → refresh mid-exam → submit → name and mark appear on the board
- two exams at once; wrong PIN; another exam's PIN; name already taken; one device in one exam only
- tab-switch alert → 3 violations → lock → unlock → reset
- admin users: add one, log in as them, set their password (signs them out), remove them; you can't remove yourself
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
