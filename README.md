# CricketIQ API

A lightweight REST API serving cricket trivia questions from a SQLite database, so CricketIQ (or any client) can fetch questions instead of bundling them in the frontend.

**Question bank: 1000 questions** across 22 categories spanning men's and women's cricket, all formats (Test, ODI, T20), records, legends, rules, grounds, and more:

Rules & Format (63) · Records & Stats (43) · World Cup - ODI (40) · World Cup - T20 (30) · IPL (62) · Teams & History (44) · Grounds & Trivia (54) · Legends & Players (82) · Women's Cricket (74) · Domestic Cricket (40) · Captains & Leadership (34) · Bowling Styles (37) · Rivalries & Trophies (22) · Cricket Terminology (34) · Test Cricket (58) · ODI Cricket (41) · T20 Cricket (41) · Batting Records (45) · Bowling Records (38) · Fielding & Wicketkeeping (35) · Franchise Leagues (39) · Iconic Matches & Moments (44)

All 1000 were written and validated for structural correctness (4 options, valid answer index) and uniqueness (no duplicate question text) — see `db/questions.json`. Recent-history facts (2024-2026 World Cups, IPL seasons, the 2025 WTC final) were verified against current sources rather than pulled from memory alone.

No native dependencies — it uses Node's built-in `node:sqlite` module (requires **Node 22.5+**) instead of `better-sqlite3`, so there's nothing to compile.

## Setup

```bash
npm install
npm run seed     # builds db/cricketiq.db from db/questions.json
npm start        # runs the API on http://localhost:4000
```

For auto-restart on file changes during development: `npm run dev`

## Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Health check + total question count |
| GET | `/api/categories` | List categories with question counts |
| GET | `/api/questions/random?count=10&category=IPL&difficulty=medium` | Get random questions. `category` and `difficulty` are optional filters. Answers are **not** included. |
| GET | `/api/questions/:id` | Get a single question by id (no answer included) |
| GET | `/api/questions/game?category=IPL&difficulty=medium` | Returns the **full** question pool in `{ id, cat, q, opts: [4 strings], ans: "correct text" }` shape — kept for admin/debug use |
| POST | `/api/questions/session` | Body: `{ "excludeIds": [1,2,3,...], "count": 400 }` → a random batch (same shape as `/game`) excluding those IDs. **This is what the frontend actually uses now** — smaller payload than fetching all 1000, and excluding a device's already-correctly-answered IDs (via localStorage) is what makes "never repeat" hold across sessions, not just within one sitting |
| POST | `/api/answer` | Body: `{ "questionId": 1, "selected": "c" }` → `{ correct, correctOption, correctText }` |
| GET | `/api/leaderboard?scope=daily\|weekly\|alltime` | Top 50 + total player count + the caller's own rank (send `Authorization: Bearer <Firebase ID token>` to get `me`). Public otherwise. |
| POST | `/api/leaderboard/submit` | Login required. Body: `{ matchId, score, correct, wrong, bestStreak }`. The server checks the numbers make sense, then adds them to today / this week / all time. Re-sending the same `matchId` is ignored. |
| DELETE | `/api/leaderboard/me` | Login required. Removes the caller from every board (used by "Reset my stats"). |
| GET | `/api/questions?page=1&pageSize=50` | Paginated list **with answers** — for admin/debug use only, don't call this from the quiz client |

### Example: fetching a 10-question round

```js
const res = await fetch("http://localhost:4000/api/questions/random?count=10");
const { questions } = await res.json();
// questions[0] = { id, category, difficulty, question, options: { a, b, c, d } }
```

### Example: checking an answer

```js
const res = await fetch("http://localhost:4000/api/answer", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ questionId: questions[0].id, selected: "c" }),
});
const { correct, correctOption, correctText } = await res.json();
```

This keeps the correct answer server-side until the user submits a guess — better than shipping the answer key in the initial response (which anyone could read in the network tab).

## CricketIQ integration — already done

`cricket_quiz_game.jsx` (delivered alongside this API) has been wired up already:

- It fetches `POST /api/questions/session` once on load — sends whatever question IDs this browser has already answered correctly (read from `localStorage`), gets back a random ~400-question batch excluding those, instead of using a hardcoded array or pulling the full 1000 every time.
- It does its own client-side shuffling and answer-checking (unchanged from before) — that's why `/game` includes the answer text directly, unlike `/random`.
- `API_BASE_URL` near the top of the file (`const API_BASE_URL = "http://localhost:4000"`) is the one thing to change if you ever run the API somewhere other than your own machine.
- If the API isn't running, the game shows a "couldn't reach the question API" screen with a Retry button instead of hanging.

**Heads-up for later:** if you ever deploy CricketIQ publicly (Vercel/Netlify/etc.) while this API only runs on your laptop, the deployed game won't be able to reach `http://localhost:4000` — that only works on the same machine. When you're ready to go beyond local, the API needs a real public URL too (Render/Railway/Fly.io all work fine for a small Express+SQLite app like this).

## Adding more questions later

`db/questions.json` is the single source of truth — `npm run seed` wipes and rebuilds the database from it every time. To add more, append entries in the same shape and re-run `npm run seed`:
```json
{ "category": "IPL", "difficulty": "medium", "question": "...", "options": ["...","...","...","..."], "answer": 0 }
```
(`answer` is the 0-indexed position of the correct option.)

## Notes

- `db/cricketiq.db` is generated — it's not meant to be committed if you put this in git (add it to `.gitignore`), since `npm run seed` regenerates it from `questions.json`.
- The `node:sqlite` module is still officially "experimental" in Node — stable enough for a project like this, but worth knowing if you ever hit a strange edge case.

## Leaderboard setup (one time)

Scores live in **Firestore**, not SQLite, because Render's free disk is wiped on every restart. The API writes to Firestore with a service account, so browsers can never write scores themselves.

1. Firebase Console → your project → ⚙ **Project settings** → **Service accounts** → **Generate new private key**. A `.json` file downloads. Keep it private: never commit it and never paste it into a chat.
2. Render → your API service → **Environment** → add a variable named `FIREBASE_SERVICE_ACCOUNT`. Paste the **entire contents** of that JSON file as the value. Save (Render redeploys).
3. Open `https://api.cricketiq.club/api/leaderboard?scope=daily`. You should see `{"scope":"daily", ...}`. If you see `Leaderboard isn't set up on the server yet`, the variable is missing or malformed (check Render logs for "Leaderboard disabled").

Rules the server enforces: ranking is total points; "today" and "this week" follow India time (resets at midnight IST, weeks start Monday); ties share a rank and are listed in the order players reached the total; a match needs 1+ answers, at most 3 wrong, and a score between 10 and 20 points per correct answer; matches can't be submitted more than once every 8 seconds, or more than 200 a day.

Run the tests with `node --test test/`.
