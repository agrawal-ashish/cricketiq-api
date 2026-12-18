// Leaderboard: Today / This week / All time, ranked by total points.
//
// Storage is Firestore (written ONLY through this API via firebase-admin, so
// browsers can never write scores directly). Render's free disk is wiped on
// every restart, which is why this doesn't use the local SQLite file.
//
//   lb_alltime/{uid}
//   lb_daily/{YYYY-MM-DD}/entries/{uid}
//   lb_weekly/{YYYY-MM-DD of that week's Monday}/entries/{uid}
//
// "Today" and "this week" follow India time (IST, UTC+5:30): the day resets
// at midnight IST and the week at Monday 00:00 IST.

const express = require("express");

const SCOPES = ["daily", "weekly", "alltime"];
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 86400000;
const TOP_LIMIT = 50;
const CACHE_MS = 10 * 1000;
const MIN_SUBMIT_GAP_MS = 8 * 1000;   // a real match can't finish faster than this
const MAX_MATCHES_PER_DAY = 200;
const MAX_WRONG_PER_MATCH = 3;        // solo mode ends at 3 lives (MAX_WRONG in the game)
const MAX_CORRECT_PER_MATCH = 1000;   // size of the question bank
const MIN_PTS_PER_CORRECT = 10;
const MAX_PTS_PER_CORRECT = 20;       // 10 base + 10 streak bonus
const RECENT_IDS_KEPT = 40;

function periodInfo(scope, now = Date.now()) {
  if (scope === "alltime") return { key: "all", startsAt: null, resetsAt: null };
  const shifted = now + IST_OFFSET_MS;
  const dayStart = Math.floor(shifted / DAY_MS) * DAY_MS;
  if (scope === "daily") {
    return {
      key: new Date(dayStart).toISOString().slice(0, 10),
      startsAt: dayStart - IST_OFFSET_MS,
      resetsAt: dayStart + DAY_MS - IST_OFFSET_MS,
    };
  }
  const sinceMonday = (new Date(dayStart).getUTCDay() + 6) % 7;
  const weekStart = dayStart - sinceMonday * DAY_MS;
  return {
    key: new Date(weekStart).toISOString().slice(0, 10),
    startsAt: weekStart - IST_OFFSET_MS,
    resetsAt: weekStart + 7 * DAY_MS - IST_OFFSET_MS,
  };
}

function collectionPath(scope, key) {
  if (scope === "alltime") return "lb_alltime";
  return `${scope === "daily" ? "lb_daily" : "lb_weekly"}/${key}/entries`;
}

function isInt(n, min, max) {
  return Number.isInteger(n) && n >= min && n <= max;
}

function validateMatch(b) {
  if (!b || typeof b !== "object") return "Body required.";
  if (typeof b.matchId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(b.matchId)) return "Bad matchId.";
  const { score, correct, wrong, bestStreak } = b;
  if (!isInt(correct, 0, MAX_CORRECT_PER_MATCH)) return "Bad correct.";
  if (!isInt(wrong, 0, MAX_WRONG_PER_MATCH)) return "Bad wrong.";
  if (correct + wrong < 1) return "Empty match.";
  if (!isInt(score, 0, MAX_PTS_PER_CORRECT * MAX_CORRECT_PER_MATCH)) return "Bad score.";
  if (score < MIN_PTS_PER_CORRECT * correct || score > MAX_PTS_PER_CORRECT * correct) return "Score doesn't match the answers.";
  if (!isInt(bestStreak, 0, correct)) return "Bad streak.";
  return null;
}

function cleanName(raw, email) {
  let n = String(raw || "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim();
  if (!n && email) n = String(email).split("@")[0];
  if (!n) n = "Player";
  return n.slice(0, 40);
}
function cleanPhoto(url) {
  return typeof url === "string" && /^https:\/\/[^\s]{1,400}$/.test(url) ? url : null;
}

function sortEntries(list) {
  // points high -> low; tie: whoever reached that total first
  return list.slice().sort((a, b) => b.points - a.points || a.updatedAt - b.updatedAt);
}
// Standard competition ranking: ties share a number (1, 2, 2, 4).
function withRanks(sorted) {
  return sorted.map((e) => ({ ...e, rank: 1 + sorted.filter((o) => o.points > e.points).length }));
}
function publicEntry(e, myUid) {
  const tot = (e.correct || 0) + (e.wrong || 0);
  return {
    rank: e.rank,
    name: e.name,
    photoURL: e.photoURL || null,
    points: e.points,
    matches: e.matches,
    accuracy: tot ? Math.round((e.correct / tot) * 100) : 0,
    bestScore: e.bestScore || 0,
    bestStreak: e.bestStreak || 0,
    isMe: !!myUid && e.uid === myUid,
  };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// deps = { db, verifyIdToken(token) -> {uid,name,picture,email}, now() }
function createLeaderboardRouter(getDeps) {
  const router = express.Router();
  const cache = new Map();

  async function loadTop(db, scope, key, now) {
    const ck = scope + "|" + key;
    const hit = cache.get(ck);
    if (hit && now - hit.at < CACHE_MS) return hit;
    const col = db.collection(collectionPath(scope, key));
    const [snap, totalSnap] = await Promise.all([
      col.orderBy("points", "desc").limit(TOP_LIMIT).get(),
      col.count().get(),
    ]);
    const entries = withRanks(sortEntries(snap.docs.map((d) => ({ uid: d.id, ...d.data() }))));
    const val = { at: now, entries, total: totalSnap.data().count };
    cache.set(ck, val);
    return val;
  }

  async function authUser(req, deps, required) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) { if (required) throw httpError(401, "Log in first."); return null; }
    try {
      const d = await deps.verifyIdToken(m[1]);
      return { uid: d.uid, name: cleanName(d.name, d.email), photoURL: cleanPhoto(d.picture) };
    } catch {
      if (required) throw httpError(401, "Your login expired. Please sign in again.");
      return null; // viewing the board with a stale token still works, just without "me"
    }
  }

  const wrap = (fn) => async (req, res) => {
    try {
      const deps = getDeps();
      if (!deps) return res.status(503).json({ error: "Leaderboard isn't set up on the server yet." });
      await fn(req, res, deps);
    } catch (err) {
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      console.error("leaderboard error:", err && err.stack ? err.stack : err);
      res.status(500).json({ error: "Something went wrong. Try again." });
    }
  };

  // GET /api/leaderboard?scope=daily|weekly|alltime
  router.get("/", wrap(async (req, res, deps) => {
    const scope = String(req.query.scope || "weekly");
    if (!SCOPES.includes(scope)) return res.status(400).json({ error: "Unknown scope." });
    const now = deps.now();
    const info = periodInfo(scope, now);
    const user = await authUser(req, deps, false);
    const top = await loadTop(deps.db, scope, info.key, now);

    let me = null;
    if (user) {
      const snap = await deps.db.doc(`${collectionPath(scope, info.key)}/${user.uid}`).get();
      if (snap.exists) {
        const mine = { uid: user.uid, ...snap.data() };
        let rank;
        if (top.entries.length < TOP_LIMIT) rank = 1 + top.entries.filter((e) => e.points > mine.points).length;
        else rank = 1 + (await deps.db.collection(collectionPath(scope, info.key)).where("points", ">", mine.points).count().get()).data().count;
        me = publicEntry({ ...mine, rank }, user.uid);
      }
    }
    res.set("Cache-Control", "no-store");
    res.json({
      scope,
      period: info,
      totalPlayers: top.total,
      entries: top.entries.map((e) => publicEntry(e, user && user.uid)),
      me,
      generatedAt: now,
    });
  }));

  // POST /api/leaderboard/submit — one finished solo match
  router.post("/submit", wrap(async (req, res, deps) => {
    const user = await authUser(req, deps, true);
    const bad = validateMatch(req.body);
    if (bad) throw httpError(400, bad);
    const m = req.body;
    const now = deps.now();
    const refs = SCOPES.map((scope) => ({
      scope,
      ref: deps.db.doc(`${collectionPath(scope, periodInfo(scope, now).key)}/${user.uid}`),
    }));
    let duplicate = false;

    await deps.db.runTransaction(async (tx) => {
      const snaps = await Promise.all(refs.map((r) => tx.get(r.ref)));
      const allTime = snaps[2].exists ? snaps[2].data() : null;
      if (allTime && (allTime.recentIds || []).includes(m.matchId)) { duplicate = true; return; }
      if (allTime && now - (allTime.lastSubmitAt || 0) < MIN_SUBMIT_GAP_MS) throw httpError(429, "Too fast. Matches can't finish that quickly.");
      if (snaps[0].exists && (snaps[0].data().matches || 0) >= MAX_MATCHES_PER_DAY) throw httpError(429, "Daily match limit reached.");

      refs.forEach((r, i) => {
        const prev = snaps[i].exists ? snaps[i].data() : {};
        const next = {
          name: user.name,
          photoURL: user.photoURL,
          points: (prev.points || 0) + m.score,
          matches: (prev.matches || 0) + 1,
          correct: (prev.correct || 0) + m.correct,
          wrong: (prev.wrong || 0) + m.wrong,
          bestScore: Math.max(prev.bestScore || 0, m.score),
          bestStreak: Math.max(prev.bestStreak || 0, m.bestStreak),
          updatedAt: now,
        };
        if (r.scope === "alltime") {
          next.lastSubmitAt = now;
          next.recentIds = [...(prev.recentIds || []), m.matchId].slice(-RECENT_IDS_KEPT);
        }
        tx.set(r.ref, next);
      });
    });

    cache.clear();
    res.json({ ok: true, duplicate });
  }));

  // DELETE /api/leaderboard/me — used by "Reset my stats"
  router.delete("/me", wrap(async (req, res, deps) => {
    const user = await authUser(req, deps, true);
    const now = deps.now();
    await Promise.all(SCOPES.map((scope) => deps.db.doc(`${collectionPath(scope, periodInfo(scope, now).key)}/${user.uid}`).delete()));
    cache.clear();
    res.json({ ok: true });
  }));

  return router;
}

// Real wiring: firebase-admin + the service account from an env var.
let realDeps;
function getRealDeps() {
  if (realDeps !== undefined) return realDeps;
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set");
    const admin = require("firebase-admin");
    const cred = JSON.parse(raw);
    if (cred.private_key) cred.private_key = cred.private_key.replace(/\\n/g, "\n");
    admin.initializeApp({ credential: admin.credential.cert(cred) });
    realDeps = {
      db: admin.firestore(),
      verifyIdToken: (t) => admin.auth().verifyIdToken(t),
      now: () => Date.now(),
    };
  } catch (err) {
    console.error("Leaderboard disabled:", err.message);
    realDeps = null;
  }
  return realDeps;
}

module.exports = createLeaderboardRouter(getRealDeps);
module.exports.createLeaderboardRouter = createLeaderboardRouter;
module.exports._internals = { periodInfo, validateMatch, withRanks, sortEntries };
