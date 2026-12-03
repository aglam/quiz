// Quiz na żywo – prosty serwer bez zależności (Node.js 18+)
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const PASS = process.env.ADMIN_PASSWORD || "quiz123";
if (!process.env.ADMIN_PASSWORD) console.log("UWAGA: ustaw zmienną ADMIN_PASSWORD (teraz hasło to: quiz123)");

const SAMPLE = `Która planeta jest największa w Układzie Słonecznym?
A) Mars
B) Jowisz
C) Wenus
D) Merkury
Poprawna: B

Ile bitów ma jeden bajt?
A) 4
B) 6
C) 8
D) 16
Poprawna: C`;

// Trwałe zapisywanie pytań: Upstash Redis (jeśli ustawione zmienne), w przeciwnym razie plik (znika po uśpieniu serwera)
const UURL = process.env.UPSTASH_REDIS_REST_URL, UTOK = process.env.UPSTASH_REDIS_REST_TOKEN;
const QFILE = path.join(__dirname, "questions.txt");
let qtext = SAMPLE;
async function rcmd(arr) {
  const r = await fetch(UURL, { method: "POST", headers: { Authorization: "Bearer " + UTOK }, body: JSON.stringify(arr) });
  const d = await r.json();
  if (d.error) throw new Error(d.error);
  return d.result;
}
async function loadQ() {
  try {
    if (UURL) { const v = await rcmd(["GET", "quiz:questions"]); if (v) qtext = v; }
    else if (fs.existsSync(QFILE)) qtext = fs.readFileSync(QFILE, "utf8");
  } catch (e) { console.log("Nie udało się wczytać pytań:", e.message); }
}
async function saveQ(t) {
  qtext = t;
  if (UURL) await rcmd(["SET", "quiz:questions", t]);
  else { try { fs.writeFileSync(QFILE, t); } catch (e) {} }
}
loadQ();

let st = { sid: "", status: "idle", qs: [] };   // qs: {q, a[4], c}
const votes = new Map();                         // cid -> { ans: {qi: c} }

function parse(t) {
  return String(t).split(/\n\s*\n/).map(b => {
    const r = b.trim().split("\n").map(x => x.trim()).filter(Boolean);
    if (r.length < 6) return null;
    const a = [0, 1, 2, 3].map(i => (r[i + 1] || "").replace(/^[A-Da-d][).:]\s*/, ""));
    const m = (r[5] || "").match(/[A-Da-d]\s*$/);
    return { q: r[0], a, c: m ? "ABCD".indexOf(m[0].toUpperCase()) : 0 };
  }).filter(Boolean);
}
function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(ok => {
    let d = "";
    req.on("data", c => { d += c; if (d.length > 300000) req.destroy(); });
    req.on("end", () => { try { ok(JSON.parse(d || "{}")); } catch (e) { ok({}); } });
  });
}
function counts() {
  const out = st.qs.map(() => [0, 0, 0, 0]);
  votes.forEach(v => Object.entries(v.ans).forEach(([qi, c]) => { if (out[qi]) out[qi][c]++; }));
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;

  if (p === "/api/state" && req.method === "GET") {
    const cid = url.searchParams.get("cid") || "";
    const idle = st.status === "idle";
    return json(res, 200, {
      sid: st.sid, status: st.status,
      qs: idle ? null : st.qs.map(({ q, a }) => ({ q, a })),
      correct: st.status === "closed" ? st.qs.map(x => x.c) : null,
      mine: (votes.get(cid) || {}).ans || {}
    });
  }
  if (p === "/api/vote" && req.method === "POST") {
    const b = await readBody(req);
    const qi = Number(b.qi), c = Number(b.c), cid = String(b.cid || "").slice(0, 64);
    if (st.status !== "open" || !cid || !(qi >= 0 && qi < st.qs.length) || !(c >= 0 && c < 4) || b.sid !== st.sid)
      return json(res, 400, { error: "niedozwolone" });
    if (!votes.has(cid)) votes.set(cid, { ans: {} });
    votes.get(cid).ans[qi] = c;
    return json(res, 200, { ok: true });
  }
  if (p.startsWith("/api/admin/")) {
    if (req.headers["x-admin"] !== PASS) return json(res, 401, { error: "złe hasło" });
    if (p === "/api/admin/state") {
      return json(res, 200, {
        sid: st.sid, status: st.status,
        qs: st.status === "idle" ? null : st.qs,
        counts: counts(), participants: votes.size
      });
    }
    if (p === "/api/admin/questions") {
      if (req.method === "POST") {
        const b = await readBody(req);
        try { await saveQ(String(b.text || "")); } catch (e) { return json(res, 500, { error: "zapis nie powiódł się: " + e.message }); }
      }
      return json(res, 200, { text: qtext, persistent: !!UURL });
    }
    if (p === "/api/admin/start" && req.method === "POST") {
      const b = await readBody(req);
      if (typeof b.text === "string" && b.text !== qtext) { try { await saveQ(b.text); } catch (e) {} }
      const qs = parse(typeof b.text === "string" ? b.text : qtext);
      if (!qs.length) return json(res, 400, { error: "brak poprawnych pytań" });
      st = { sid: String(Date.now()), status: "open", qs };
      votes.clear();
      return json(res, 200, { ok: true });
    }
    if (p === "/api/admin/stop" && req.method === "POST") {
      if (st.status === "open") st.status = "closed";
      return json(res, 200, { ok: true });
    }
    if (p === "/api/admin/reset" && req.method === "POST") {
      st = { sid: "", status: "idle", qs: [] };
      votes.clear();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "nie ma" });
  }
  if (p === "/" || p === "/prowadzacy") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(fs.readFileSync(path.join(__dirname, "index.html")));
  }
  res.writeHead(404); res.end("Nie znaleziono");
});
server.listen(PORT, () => console.log("Quiz działa na porcie " + PORT));
