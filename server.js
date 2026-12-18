const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const db = require("./db/connection");
const questionsRouter = require("./routes/questions");
const leaderboardRouter = require("./routes/leaderboard");

process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT EXCEPTION:", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED REJECTION:", reason);
});

const app = express();
const PORT = process.env.PORT || 4000;

// Render sits behind one proxy. Without this, every visitor looks like the
// same IP and the rate limiters below would count all players together.
app.set("trust proxy", 1);

// CORS: only your real frontend domains can call this API from a browser,
// instead of the previous wide-open "*". Includes the workers.dev fallback
// domain and localhost for local development.
const ALLOWED_ORIGINS = [
  "https://cricketiq.club",
  "https://www.cricketiq.club",
  "https://cricketiq-frontend.agrawal-ashish94.workers.dev",
  "http://localhost:5173", // Vite dev server default
  "http://localhost:3000",
];
app.use(cors({
  origin: (origin, callback) => {
    // requests with no Origin header (curl, server-to-server, mobile apps)
    // are allowed through — CORS only governs browser-based requests anyway
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    callback(new Error("Not allowed by CORS"));
  },
}));

// Rate limiting: generous enough for real gameplay (one request per app
// load) while blocking abusive/scripted traffic. Applies per IP address.
// Leaderboard has its own, roomier limit (switching tabs + refreshes) and is
// mounted before the general limiter so it isn't counted twice.
const leaderboardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — please slow down and try again shortly." },
});
app.use("/api/leaderboard", leaderboardLimiter, express.json({ limit: "2kb" }), leaderboardRouter);

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60,                  // 60 requests per IP per window
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests — please slow down and try again shortly." },
});
app.use("/api", apiLimiter);

app.use(express.json());

app.get("/api/health", (req, res) => {
  const total = db.prepare("SELECT COUNT(*) as count FROM questions").get().count;
  res.json({ status: "ok", totalQuestions: total });
});

app.use("/api", questionsRouter);

app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});

app.listen(PORT, () => {
  console.log(`CricketIQ API running at http://localhost:${PORT}`);
});
