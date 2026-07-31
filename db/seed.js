const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const DB_PATH = path.join(__dirname, "cricketiq.db");
const SCHEMA_PATH = path.join(__dirname, "schema.sql");
const QUESTIONS_PATH = path.join(__dirname, "questions.json");

const optionKeys = ["a", "b", "c", "d"];

function seed() {
  // Start fresh each time this is run
  if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);

  const db = new DatabaseSync(DB_PATH);
  db.exec(fs.readFileSync(SCHEMA_PATH, "utf8"));

  const questions = JSON.parse(fs.readFileSync(QUESTIONS_PATH, "utf8"));

  const insert = db.prepare(`
    INSERT INTO questions (category, difficulty, question, option_a, option_b, option_c, option_d, correct_option)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN");
  for (const q of questions) {
    insert.run(
      q.category,
      q.difficulty,
      q.question,
      q.options[0],
      q.options[1],
      q.options[2],
      q.options[3],
      optionKeys[q.answer]
    );
  }
  db.exec("COMMIT");

  const total = db.prepare("SELECT COUNT(*) as count FROM questions").get();
  console.log(`Seeded ${total.count} questions into ${DB_PATH}`);

  const counts = db
    .prepare("SELECT category, COUNT(*) as count FROM questions GROUP BY category ORDER BY category")
    .all();
  console.table(counts);

  db.close();
}

seed();
