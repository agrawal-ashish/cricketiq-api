const express = require("express");
const db = require("../db/connection");

const router = express.Router();
const VALID_OPTIONS = ["a", "b", "c", "d"];

function rowToPublicQuestion(row) {
  return {
    id: row.id,
    category: row.category,
    difficulty: row.difficulty,
    question: row.question,
    options: {
      a: row.option_a,
      b: row.option_b,
      c: row.option_c,
      d: row.option_d,
    },
  };
}

// GET /api/categories — list categories with question counts
router.get("/categories", (req, res) => {
  const rows = db
    .prepare(
      "SELECT category, COUNT(*) as count FROM questions GROUP BY category ORDER BY category"
    )
    .all();
  res.json({ categories: rows });
});

// GET /api/questions/random?count=10&category=IPL&difficulty=medium
// Returns questions WITHOUT the correct answer — safe to send to the client.
router.get("/questions/random", (req, res) => {
  const { category, difficulty } = req.query;

  const conditions = [];
  const params = [];

  if (category) {
    conditions.push("category = ?");
    params.push(category);
  }
  if (difficulty) {
    conditions.push("difficulty = ?");
    params.push(difficulty);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const totalMatching = db
    .prepare(`SELECT COUNT(*) as count FROM questions ${where}`)
    .get(...params).count;

  const count = Math.min(parseInt(req.query.count, 10) || 10, totalMatching);

  // ORDER BY RANDOM() is fine at this table size (a few hundred rows)
  const rows = db
    .prepare(`SELECT * FROM questions ${where} ORDER BY RANDOM() LIMIT ?`)
    .all(...params, count);

  if (rows.length === 0) {
    return res.status(404).json({
      error: "No questions matched that category/difficulty combination.",
    });
  }

  res.json({ count: rows.length, questions: rows.map(rowToPublicQuestion) });
});

// GET /api/questions/game?category=IPL&difficulty=medium
// Returns the FULL question pool (with answers included) in the exact shape
// CricketIQ's frontend expects: { id, cat, q, opts: [4 strings], ans: "correct text" }.
// This is intentional, not an oversight — CricketIQ shuffles options and checks
// answers entirely client-side (same as when questions were hardcoded in the
// bundle), so the client needs the answer text up front. Don't reuse this
// endpoint for anything where the client shouldn't be able to see answers.
router.get("/questions/game", (req, res) => {
  const { category, difficulty } = req.query;

  const conditions = [];
  const params = [];

  if (category) {
    conditions.push("category = ?");
    params.push(category);
  }
  if (difficulty) {
    conditions.push("difficulty = ?");
    params.push(difficulty);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT * FROM questions ${where}`).all(...params);

  const questions = rows.map((row) => ({
    id: row.id,
    cat: row.category,
    q: row.question,
    opts: [row.option_a, row.option_b, row.option_c, row.option_d],
    ans: row[`option_${row.correct_option}`],
  }));

  res.json({ count: questions.length, questions });
});

// POST /api/questions/session   body: { excludeIds: [1,2,3,...], count: 300 }
// Same shape as /questions/game, but returns a random, capped-size batch that
// excludes IDs the client already has marked as correctly-answered. This is
// what the frontend actually uses on load: keeps the payload small (faster
// load, especially on mobile) while ensuring a returning player — whose
// excludeIds list grows over time via localStorage — keeps seeing fresh
// questions instead of the same fixed batch every session. Uses POST rather
// than a query string specifically because excludeIds can grow into the
// hundreds for a long-time player, which would blow past safe URL length.
//
// Filtering happens in JS, not SQL: node:sqlite (still experimental) has been
// observed to hard-crash the whole process on a parameterized NOT IN clause
// with several hundred values — not a catchable JS error, the process just
// dies. The table is only ~1000 rows, so pulling everything matching
// category/difficulty and filtering in memory is both safer and simpler.
router.post("/questions/session", (req, res) => {
  const { excludeIds, count, category, difficulty } = req.body || {};

  const batchSize = Math.min(Math.max(parseInt(count, 10) || 300, 1), 1000);
  const excludeSet = new Set(
    Array.isArray(excludeIds) ? excludeIds.filter((id) => Number.isInteger(id)) : []
  );

  const conditions = [];
  const params = [];
  if (category) { conditions.push("category = ?"); params.push(category); }
  if (difficulty) { conditions.push("difficulty = ?"); params.push(difficulty); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const allRows = db.prepare(`SELECT * FROM questions ${where}`).all(...params);

  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  let pool = allRows.filter((row) => !excludeSet.has(row.id));

  // Safety net: if excluding already-correct questions leaves too small a
  // pool (a player has correctly answered nearly everything), top back up
  // with previously-seen questions rather than returning a tiny batch.
  if (pool.length < Math.min(batchSize, 50)) {
    pool = allRows;
  }

  const rows = shuffle(pool).slice(0, batchSize);

  const questions = rows.map((row) => ({
    id: row.id,
    cat: row.category,
    q: row.question,
    opts: [row.option_a, row.option_b, row.option_c, row.option_d],
    ans: row[`option_${row.correct_option}`],
  }));

  res.json({ count: questions.length, questions });
});

// GET /api/questions/:id — a single question, no answer included
router.get("/questions/:id", (req, res) => {
  const row = db
    .prepare("SELECT * FROM questions WHERE id = ?")
    .get(req.params.id);

  if (!row) return res.status(404).json({ error: "Question not found." });
  res.json(rowToPublicQuestion(row));
});

// NOTE: a GET /api/questions admin/debug endpoint (paginated list WITH
// answers included) used to live here during development. Removed — it had
// zero protection and would have let anyone dump the entire answer key. It
// was never used by the live game (which only calls /questions/session).
// If you need it again for your own debugging, add real protection first
// (e.g., require a secret header only you know) rather than restoring it as-is.

// POST /api/answer  { questionId, selected: "a" | "b" | "c" | "d" }
router.post("/answer", (req, res) => {
  const { questionId, selected } = req.body || {};

  if (!questionId || !VALID_OPTIONS.includes(selected)) {
    return res.status(400).json({
      error: "Body must include a numeric questionId and selected in ['a','b','c','d'].",
    });
  }

  const row = db
    .prepare("SELECT * FROM questions WHERE id = ?")
    .get(questionId);

  if (!row) return res.status(404).json({ error: "Question not found." });

  const correct = row.correct_option === selected;
  const correctText = row[`option_${row.correct_option}`];

  res.json({
    correct,
    correctOption: row.correct_option,
    correctText,
  });
});

module.exports = router;
