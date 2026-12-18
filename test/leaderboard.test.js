const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const { createLeaderboardRouter, _internals } = require("../routes/leaderboard");

// Minimal in-memory Firestore: just the calls the router makes.
function fakeDb() {
  const store = new Map();
  const snapOf = (path) => ({ id: path.split("/").pop(), exists: store.has(path), data: () => store.get(path) });
  const docRef = (path) => ({ path, get: async () => snapOf(path), set: async (d) => void store.set(path, { ...d }), delete: async () => void store.delete(path) });
  const colQuery = (colPath, filters = [], order = null, lim = null) => ({
    orderBy: (f, dir) => colQuery(colPath, filters, [f, dir], lim),
    limit: (n) => colQuery(colPath, filters, order, n),
    where: (f, op, v) => colQuery(colPath, [...filters, [f, op, v]], order, lim),
    _docs() {
      let rows = [...store.entries()].filter(([p]) => p.startsWith(colPath + "/") && !p.slice(colPath.length + 1).includes("/"));
      filters.forEach(([f, op, v]) => { rows = rows.filter(([, d]) => (op === ">" ? d[f] > v : false)); });
      if (order) rows.sort((a, b) => (order[1] === "desc" ? b[1][order[0]] - a[1][order[0]] : a[1][order[0]] - b[1][order[0]]));
      if (lim) rows = rows.slice(0, lim);
      return rows.map(([p]) => snapOf(p));
    },
    get: async function () { return { docs: this._docs() }; },
    count: function () { return { get: async () => ({ data: () => ({ count: this._docs().length }) }) }; },
  });
  return {
    store,
    doc: docRef,
    collection: (p) => colQuery(p),
    runTransaction: async (fn) => {
      const writes = [];
      const tx = { get: async (ref) => ref.get(), set: (ref, d) => writes.push([ref, d]) };
      await fn(tx);
      for (const [ref, d] of writes) await ref.set(d);
    },
  };
}

async function setup(startAt) {
  const db = fakeDb();
  let clock = startAt;
  const users = {
    tokA: { uid: "A", name: "Ashish Agrawal", picture: "https://x.test/a.png" },
    tokB: { uid: "B", name: "Ravi Kumar", email: "ravi@x.test" },
    tokC: { uid: "C", email: "cee@x.test" },
  };
  const deps = { db, now: () => clock, verifyIdToken: async (t) => { if (!users[t]) throw new Error("bad"); return users[t]; } };
  const app = express();
  app.use("/api/leaderboard", express.json(), createLeaderboardRouter(() => deps));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/leaderboard`;
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  let n = 0;
  const submit = (tok, score, correct, wrong, bestStreak, extra = {}) =>
    call("POST", "/submit", tok, { matchId: "match-" + ++n + "-xxxxxxxx", score, correct, wrong, bestStreak, ...extra });
  return { call, submit, advance: (ms) => (clock += ms), set: (t) => (clock = t), close: () => server.close(), db, deps };
}

const T0 = Date.UTC(2026, 11, 18, 6, 0, 0); // Fri 18 Dec 2026, 11:30 IST

test("period keys follow IST", () => {
  const { periodInfo } = _internals;
  const d = periodInfo("daily", T0);
  assert.equal(d.key, "2026-12-18");
  assert.equal(new Date(d.resetsAt).toISOString(), "2026-12-18T18:30:00.000Z"); // midnight IST
  const w = periodInfo("weekly", T0);
  assert.equal(w.key, "2026-12-14"); // Monday
  assert.equal(new Date(w.resetsAt).toISOString(), "2026-12-20T18:30:00.000Z"); // next Monday 00:00 IST
  // 23:45 IST on Sunday still belongs to the same week; 00:15 IST Monday starts a new one
  assert.equal(periodInfo("weekly", Date.UTC(2026, 11, 20, 18, 15)).key, "2026-12-14");
  assert.equal(periodInfo("weekly", Date.UTC(2026, 11, 20, 18, 45)).key, "2026-12-21");
  assert.equal(periodInfo("alltime", T0).resetsAt, null);
});

test("empty board: zero players, no me", async () => {
  const s = await setup(T0);
  for (const scope of ["daily", "weekly", "alltime"]) {
    const r = await s.call("GET", "?scope=" + scope);
    assert.equal(r.status, 200); assert.equal(r.body.totalPlayers, 0); assert.deepEqual(r.body.entries, []); assert.equal(r.body.me, null);
  }
  const lg = await s.call("GET", "?scope=daily", "tokA"); assert.equal(lg.body.me, null);
  s.close();
});

test("one player appears on all three boards as #1 and is marked as me only for them", async () => {
  const s = await setup(T0);
  const r = await s.submit("tokA", 60, 5, 1, 4); assert.equal(r.status, 200);
  for (const scope of ["daily", "weekly", "alltime"]) {
    const g = await s.call("GET", "?scope=" + scope, "tokA");
    assert.equal(g.body.totalPlayers, 1);
    assert.equal(g.body.entries.length, 1);
    assert.equal(g.body.entries[0].rank, 1); assert.equal(g.body.entries[0].points, 60); assert.equal(g.body.entries[0].isMe, true);
    assert.equal(g.body.entries[0].name, "Ashish Agrawal"); assert.equal(g.body.entries[0].accuracy, 83);
    assert.equal(g.body.me.rank, 1);
  }
  const other = await s.call("GET", "?scope=daily", "tokB");
  assert.equal(other.body.entries[0].isMe, false); assert.equal(other.body.me, null);
  const anon = await s.call("GET", "?scope=daily"); assert.equal(anon.body.entries[0].isMe, false);
  assert.ok(!("uid" in anon.body.entries[0]), "uids must not leak");
  s.close();
});

test("two players ranked, points accumulate, ties share a rank", async () => {
  const s = await setup(T0);
  await s.submit("tokA", 40, 4, 3, 2); s.advance(20000);
  await s.submit("tokB", 100, 7, 2, 5); s.advance(20000);
  await s.submit("tokA", 30, 3, 3, 2); s.advance(20000); // A total 70
  let g = await s.call("GET", "?scope=weekly", "tokA");
  assert.deepEqual(g.body.entries.map((e) => [e.name, e.points, e.rank]), [["Ravi Kumar", 100, 1], ["Ashish Agrawal", 70, 2]]);
  assert.equal(g.body.me.rank, 2); assert.equal(g.body.entries[1].matches, 2);
  await s.submit("tokA", 30, 3, 3, 2); // A total 100 -> tie
  g = await s.call("GET", "?scope=weekly", "tokA");
  assert.deepEqual(g.body.entries.map((e) => e.rank), [1, 1]);
  assert.equal(g.body.entries[0].name, "Ravi Kumar", "tie: whoever reached it first lists first");
  const c = await s.submit("tokC", 20, 2, 1, 1); assert.equal(c.status, 200);
  g = await s.call("GET", "?scope=alltime", "tokC");
  assert.deepEqual(g.body.entries.map((e) => e.rank), [1, 1, 3]);
  assert.equal(g.body.entries[2].name, "cee", "falls back to email name");
  s.close();
});

test("today resets at midnight IST but week and all-time keep the points", async () => {
  const s = await setup(T0);
  await s.submit("tokA", 50, 4, 1, 3);
  s.set(Date.UTC(2026, 11, 18, 18, 45)); // 00:15 IST Saturday
  const d = await s.call("GET", "?scope=daily", "tokA"); assert.equal(d.body.totalPlayers, 0); assert.equal(d.body.me, null);
  const w = await s.call("GET", "?scope=weekly", "tokA"); assert.equal(w.body.me.points, 50);
  const a = await s.call("GET", "?scope=alltime", "tokA"); assert.equal(a.body.me.points, 50);
  s.set(Date.UTC(2026, 11, 20, 18, 45)); // Monday 00:15 IST: new week
  assert.equal((await s.call("GET", "?scope=weekly", "tokA")).body.totalPlayers, 0);
  assert.equal((await s.call("GET", "?scope=alltime", "tokA")).body.me.points, 50);
  s.close();
});

test("me is ranked correctly even outside the top 50", async () => {
  const s = await setup(T0);
  for (let i = 0; i < 55; i++) s.db.store.set(`lb_alltime/P${i}`, { name: "P" + i, points: 1000 + i, matches: 1, correct: 5, wrong: 1, updatedAt: i });
  s.db.store.set("lb_alltime/A", { name: "Ashish Agrawal", points: 10, matches: 1, correct: 1, wrong: 0, updatedAt: 1 });
  const g = await s.call("GET", "?scope=alltime", "tokA");
  assert.equal(g.body.entries.length, 50); assert.equal(g.body.totalPlayers, 56);
  assert.equal(g.body.me.rank, 56); assert.ok(!g.body.entries.some((e) => e.isMe));
  s.close();
});

test("cheating and abuse are rejected", async () => {
  const s = await setup(T0);
  const noAuth = await s.call("POST", "/submit", null, { matchId: "abcdefgh12", score: 10, correct: 1, wrong: 0, bestStreak: 1 });
  assert.equal(noAuth.status, 401);
  const badTok = await s.submit("nope", 10, 1, 0, 1); assert.equal(badTok.status, 401);
  assert.equal((await s.submit("tokA", 9999, 3, 0, 3)).status, 400, "score too high for answers");
  assert.equal((await s.submit("tokA", 5, 1, 0, 1)).status, 400, "score too low");
  assert.equal((await s.submit("tokA", 10, 1, 9, 1)).status, 400, "too many wrong");
  assert.equal((await s.submit("tokA", 0, 0, 0, 0)).status, 400, "empty match");
  assert.equal((await s.submit("tokA", 10, 1, 0, 5)).status, 400, "streak > correct");
  assert.equal((await s.submit("tokA", 10.5, 1, 0, 1)).status, 400, "non-integer");
  assert.equal((await s.call("POST", "/submit", "tokA", { matchId: "x", score: 10, correct: 1, wrong: 0, bestStreak: 1 })).status, 400, "bad id");
  assert.equal((await s.call("GET", "?scope=bogus")).status, 400);
  assert.equal((await s.call("GET", "?scope=daily")).body.totalPlayers, 0, "nothing leaked in");
  const ok = await s.submit("tokA", 10, 1, 0, 1); assert.equal(ok.status, 200);
  assert.equal((await s.submit("tokA", 10, 1, 0, 1)).status, 429, "second match within seconds");
  s.advance(10000);
  assert.equal((await s.submit("tokA", 10, 1, 0, 1)).status, 200);
  s.close();
});

test("same match sent twice (retry) is counted once", async () => {
  const s = await setup(T0);
  const body = { matchId: "retry-me-12345", score: 30, correct: 2, wrong: 1, bestStreak: 2 };
  assert.equal((await s.call("POST", "/submit", "tokA", body)).body.duplicate, false);
  s.advance(1000);
  const again = await s.call("POST", "/submit", "tokA", body);
  assert.equal(again.status, 200); assert.equal(again.body.duplicate, true);
  assert.equal((await s.call("GET", "?scope=alltime", "tokA")).body.me.points, 30);
  s.close();
});

test("reset removes the player from every board", async () => {
  const s = await setup(T0);
  await s.submit("tokA", 40, 3, 1, 3); await s.submit("tokB", 20, 2, 1, 2);
  assert.equal((await s.call("DELETE", "/me", "tokA")).status, 200);
  const g = await s.call("GET", "?scope=alltime", "tokB");
  assert.deepEqual(g.body.entries.map((e) => e.name), ["Ravi Kumar"]);
  assert.equal((await s.call("GET", "?scope=daily", "tokA")).body.me, null);
  assert.equal((await s.call("DELETE", "/me")).status, 401);
  s.close();
});

test("503 (not 500) when the service account isn't configured", async () => {
  const app = express(); app.use("/lb", createLeaderboardRouter(() => null));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/lb?scope=daily`);
  assert.equal(res.status, 503); server.close();
});
