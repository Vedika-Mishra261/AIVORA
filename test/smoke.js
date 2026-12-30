"use strict";

/*
 * AIVORA smoke tests - dependency-free (Node's built-in http/fetch).
 * Boots the server on a test port and checks the frontend, backend,
 * database, security hardening and error handling.
 *
 *   npm test
 */

const { spawn } = require("child_process");
const path = require("path");

const PORT = process.env.TEST_PORT || "3999";
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log(`  \u2713 ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  \u2717 ${name}${extra ? ` -> ${extra}` : ""}`);
  }
}

function skip(name) {
  skipped += 1;
  console.log(`  - ${name} (skipped)`);
}

async function req(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { res, text, json, headers: res.headers };
}

async function waitForServer(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function main() {
  const serverPath = path.join(__dirname, "..", "server.js");
  const child = spawn(
    process.execPath,
    ["--env-file-if-exists=.env", serverPath],
    { cwd: path.join(__dirname, ".."), env: { ...process.env, PORT }, stdio: ["ignore", "pipe", "pipe"] }
  );

  let serverLog = "";
  child.stdout.on("data", (d) => (serverLog += d.toString()));
  child.stderr.on("data", (d) => (serverLog += d.toString()));

  const cleanup = () => {
    if (!child.killed) child.kill();
  };
  process.on("exit", cleanup);

  const up = await waitForServer();
  if (!up) {
    console.error("Server did not start. Log:\n" + serverLog);
    cleanup();
    process.exit(1);
  }

  console.log("\nHealth & config");
  {
    const { res, json } = await req("/health");
    ok("GET /health -> 200", res.status === 200, res.status);
    ok("health.status is ok", json && json.status === "ok");

    const cfg = await req("/api/config");
    ok("GET /api/config -> 200", cfg.res.status === 200, cfg.res.status);
    ok(
      "config exposes llm backend",
      cfg.json && cfg.json.llm && cfg.json.llm.provider === "ollama"
    );
    ok(
      "config reports aiMode",
      cfg.json && ["ollama", "live", "offline"].includes(cfg.json.aiMode),
      cfg.json && cfg.json.aiMode
    );
  }

  console.log("\nSecurity headers");
  {
    const { headers } = await req("/");
    ok("X-Content-Type-Options: nosniff", headers.get("x-content-type-options") === "nosniff");
    ok("X-Frame-Options: DENY", headers.get("x-frame-options") === "DENY");
    ok("Referrer-Policy set", !!headers.get("referrer-policy"));
    ok("x-powered-by hidden", !headers.get("x-powered-by"));
  }

  console.log("\nStatic file protection");
  {
    for (const p of ["/setup.sql", "/server.js", "/db.js", "/schema.sql", "/package.json", "/package-lock.json"]) {
      const { res } = await req(p);
      ok(`private file blocked: ${p}`, res.status === 404, res.status);
    }
    const js = await req("/script.js");
    ok("frontend asset served: /script.js", js.res.status === 200, js.res.status);
    const css = await req("/styles.css");
    ok("frontend asset served: /styles.css", css.res.status === 200, css.res.status);
    const idx = await req("/");
    ok("index served at /", idx.res.status === 200);
  }

  console.log("\nError handling");
  {
    const nf = await req("/api/does-not-exist");
    ok("unknown API route -> 404 JSON", nf.res.status === 404 && nf.json && nf.json.error, nf.res.status);

    const bad = await req("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    ok("malformed JSON -> 400 JSON", bad.res.status === 400 && bad.json, bad.res.status);

    const long = await req("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x".repeat(20001) }),
    });
    ok("oversized prompt -> 413", long.res.status === 413, long.res.status);
  }

  console.log("\nAI chat (offline fallback)");
  {
    const chat = await req("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hello there", provider: "groq" }),
    });
    ok("POST /api/chat -> 200", chat.res.status === 200, chat.res.status);
    ok("chat returns a reply", chat.json && typeof chat.json.reply === "string" && chat.json.reply.length > 0);
    ok("chat returns a provider", chat.json && !!chat.json.provider);

    const unknown = await req("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hi", provider: "nope" }),
    });
    ok("unknown provider -> 400", unknown.res.status === 400, unknown.res.status);
  }

  console.log("\nData analysis");
  {
    const csv = "name,sales\nA,10\nB,20\nC,30\n";
    const a = await req("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "t.csv", content: csv }),
    });
    ok("POST /api/analyze (csv) -> 200", a.res.status === 200, a.res.status);
    ok("analyze detects csv", a.json && a.json.type === "csv");
    ok("analyze finds 2 columns", a.json && a.json.columns && a.json.columns.length === 2);
    ok("analyze finds 3 rows", a.json && a.json.rows === 3, a.json && a.json.rows);
  }

  console.log("\nDatabase & auth");
  const dbHealth = await req("/health/db");
  const dbUp = dbHealth.res.status === 200;
  if (!dbUp) {
    skip("auth flow (database not available)");
  } else {
    const email = `smoke_${Date.now()}_${Math.random().toString(36).slice(2)}@example.com`;
    const password = "secret123";

    const weak = await req("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Bad", email: "not-an-email", password }),
    });
    ok("signup rejects bad email -> 400", weak.res.status === 400, weak.res.status);

    const short = await req("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Bad", email, password: "123" }),
    });
    ok("signup rejects short password -> 400", short.res.status === 400, short.res.status);

    const signup = await req("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Smoke Tester", email, password }),
    });
    ok("signup -> 201", signup.res.status === 201, signup.res.status);
    const token = signup.json && signup.json.token;
    ok("signup returns token", !!token);
    const auth = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    const dup = await req("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Smoke Tester", email, password }),
    });
    ok("duplicate signup -> 409", dup.res.status === 409, dup.res.status);

    const me = await req("/api/auth/me", { headers: auth });
    ok("GET /api/auth/me with token -> 200", me.res.status === 200, me.res.status);

    const noauth = await req("/api/auth/me");
    ok("GET /api/auth/me without token -> 401", noauth.res.status === 401, noauth.res.status);

    const badLogin = await req("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "wrong-password" }),
    });
    ok("login wrong password -> 401", badLogin.res.status === 401, badLogin.res.status);

    const login = await req("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    ok("login -> 200", login.res.status === 200, login.res.status);

    const bookmark = await req("/api/bookmarks", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ section: "movie", refId: "tt1", title: "Test Movie" }),
    });
    ok("POST /api/bookmarks -> 201", bookmark.res.status === 201, bookmark.res.status);

    const listBm = await req("/api/bookmarks?section=movie", { headers: auth });
    ok("GET /api/bookmarks -> 200", listBm.res.status === 200 && listBm.json.bookmarks.length >= 1);

    // Malformed quiz metadata must not break the aggregate endpoint.
    const badMeta = await req("/api/activity", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ section: "quiz", action: "complete", refId: "1", meta: { score: "abc", total: "x" } }),
    });
    ok("POST /api/activity (malformed meta) -> 201", badMeta.res.status === 201, badMeta.res.status);
    const quizBest = await req("/api/quiz/best", { headers: auth });
    ok("GET /api/quiz/best stays 200 with bad meta", quizBest.res.status === 200, quizBest.res.status);

    const overview = await req("/api/overview", { headers: auth });
    ok("GET /api/overview -> 200", overview.res.status === 200, overview.res.status);

    const logout = await req("/api/auth/logout", { method: "POST", headers: auth });
    ok("logout -> 200", logout.res.status === 200, logout.res.status);
    const meAfter = await req("/api/auth/me", { headers: auth });
    ok("token invalid after logout -> 401", meAfter.res.status === 401, meAfter.res.status);

    // Re-login to delete the account (cleanup).
    const login2 = await req("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const token2 = login2.json && login2.json.token;
    const del = await req("/api/account", { method: "DELETE", headers: { Authorization: `Bearer ${token2}` } });
    ok("DELETE /api/account -> 200", del.res.status === 200, del.res.status);
  }

  console.log("\nRate limiting");
  {
    let got429 = false;
    for (let i = 0; i < 40; i += 1) {
      const r = await req("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "x@example.com", password: "nope" }),
      });
      if (r.res.status === 429) {
        got429 = true;
        const retry = r.headers.get("retry-after");
        ok("429 includes Retry-After", !!retry);
        break;
      }
    }
    ok("auth brute-force is rate limited (429)", got429);
  }

  cleanup();

  console.log(`\nResults: ${passed} passed, ${failed} failed, ${skipped} skipped\n`);
  if (failed) {
    console.log("Failed checks:");
    failures.forEach((f) => console.log("  - " + f));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("Test harness error:", err);
  process.exit(1);
});
