"use strict";

const crypto = require("crypto");
const express = require("express");
const { pool, initDb, isConfigured, isReady } = require("./db");
const ollama = require("./ollamaService");
const codeRunner = require("./codeRunner");

const app = express();
const PORT = process.env.PORT || 3000;

// Don't advertise the framework.
app.disable("x-powered-by");

app.use(express.json({ limit: "3mb" }));

// Basic security headers (no external deps).
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  next();
});

/* CORS: let the frontend call this API when it is served from a different
   origin (e.g. a static dev server or a file:// page). Same-origin requests
   are unaffected. Restrict with CORS_ORIGINS in .env if desired. */
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
app.use((req, res, next) => {
  const origin = req.get("origin");
  if (origin && (!CORS_ORIGINS.length || CORS_ORIGINS.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET,POST,PUT,PATCH,DELETE,OPTIONS"
    );
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* Simple in-memory fixed-window rate limiter (per client IP).
   No external dependency; expired buckets are swept periodically. */
function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now > entry.reset) hits.delete(key);
    }
  }, windowMs);
  if (typeof sweep.unref === "function") sweep.unref();

  return function rateLimit(req, res, next) {
    const now = Date.now();
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    let entry = hits.get(key);
    if (!entry || now > entry.reset) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((entry.reset - now) / 1000)));
      return res
        .status(429)
        .json({ error: message || "Too many requests. Please slow down." });
    }
    next();
  };
}

// Only the frontend assets are public. Source, schema, config and lock
// files (which may contain secrets) must never be downloadable.
const PUBLIC_ASSETS = /^\/(index\.html|script\.js|styles\.css|favicon\.ico)$/i;
const PRIVATE_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|json|sql|md|markdown|map|lock|env|ini|yml|yaml|toml|bak|log)$/i;
app.use((req, res, next) => {
  let pathname = req.path || "/";
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return res.status(400).json({ error: "Bad request" });
  }
  if (PRIVATE_EXT.test(pathname) && !PUBLIC_ASSETS.test(pathname)) {
    return res.status(404).json({ error: "Not found" });
  }
  next();
});

// Reuse the existing frontend (index.html, styles.css, script.js)
app.use(express.static(__dirname, { index: "index.html", dotfiles: "ignore" }));

// Rate limits: strict on auth, generous on the rest of the API.
const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many attempts. Please try again later.",
});
const aiLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 60,
  message: "Too many AI requests. Please wait a moment.",
});
const codeLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 40,
  message: "Too many code runs. Please wait a moment.",
});
const apiLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 300 });
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/signup", authLimiter);
app.use("/api/chat", aiLimiter);
app.use("/api/analyze", aiLimiter);
app.use("/api/run", codeLimiter);
app.use("/api", apiLimiter);

/* ------------------------------------------------------------------ *
 * Auth helpers (no external deps - Node's built-in crypto)
 * ------------------------------------------------------------------ */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hash] = stored.split(":");
  const expected = Buffer.from(hash, "hex");
  const candidate = crypto.scryptSync(password, salt, 64);
  return (
    candidate.length === expected.length &&
    crypto.timingSafeEqual(candidate, expected)
  );
}

function bearerToken(req) {
  const header = req.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

const SESSION_TTL_DAYS = 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Create a session token with an expiry, so tokens don't live forever.
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO sessions (token, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [token, userId, SESSION_TTL_DAYS]
  );
  return token;
}

async function purgeExpiredSessions(userId) {
  try {
    await pool.query(
      "DELETE FROM sessions WHERE user_id = $1 AND expires_at <= now()",
      [userId]
    );
  } catch (err) {
    console.error("Session cleanup failed:", err.message);
  }
}

// Attach req.user from a valid session token, if one is present.
async function attachUser(req, res, next) {
  req.user = null;
  const token = bearerToken(req);
  if (!token || !isReady()) return next();
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.email, u.created_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token = $1 AND s.expires_at > now()`,
      [token]
    );
    if (rows[0]) {
      req.user = rows[0];
      req.token = token;
    }
  } catch (err) {
    console.error("Session lookup failed:", err.message);
  }
  next();
}

function requireDb(req, res, next) {
  if (!isConfigured()) {
    return res.status(503).json({ error: "Database is not configured" });
  }
  if (!isReady()) {
    return res.status(503).json({ error: "Database is not ready" });
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "Not authenticated" });
  next();
}

app.use(attachUser);

/* ------------------------------------------------------------------ *
 * Health
 * ------------------------------------------------------------------ */
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "multi-ai-backend",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

app.get("/health/db", async (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({
      status: "unavailable",
      database: "not configured",
      message: "DATABASE_URL is not set",
    });
  }
  try {
    const { rows } = await pool.query("SELECT 1 AS ok");
    res.status(200).json({
      status: "ok",
      database: "connected",
      result: rows[0]?.ok ?? null,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error("Database health check failed:", err.message);
    res.status(503).json({
      status: "error",
      database: "unreachable",
      message: "Database connection failed",
    });
  }
});

// Reports the AI backend, external APIs and database status.
// Handy for verifying the whole stack is wired up.
app.get("/api/config", (req, res) => {
  res.json({
    database: !isConfigured()
      ? "not-configured"
      : isReady()
      ? "ready"
      : "connecting",
    aiMode: "ollama",
    offlineFallback: true,
    llm: {
      provider: "ollama",
      model: ollama.MODEL,
      endpoint: ollama.API_URL,
    },
    apis: {
      cinemeta: CINEMETA_BASE,
      metaPoster: META_POSTER_BASE,
      appleRss: APPLE_RSS,
      itunes: ITUNES,
      freetogame: FREETOGAME_BASE,
      openlibrary: OPENLIBRARY_BASE,
      googleNews: GOOGLE_NEWS_BASE,
      wikipedia: WIKIPEDIA_API_BASE,
    },
  });
});

/* ------------------------------------------------------------------ *
 * Auth endpoints
 * ------------------------------------------------------------------ */
app.post("/api/auth/signup", requireDb, async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!name || !email || !password) {
    return res.status(400).json({
      error: "Name, email and password are required",
    });
  }
  if (name.length > 100 || email.length > 254 || password.length > 200) {
    return res.status(400).json({ error: "Input is too long" });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "Please enter a valid email address" });
  }
  if (password.length < 6) {
    return res.status(400).json({
      error: "Password must be at least 6 characters",
    });
  }

  try {
    const passwordHash = hashPassword(password);
    const { rows } = await pool.query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, created_at`,
      [name, email, passwordHash]
    );
    const user = rows[0];
    const token = await createSession(user.id);
    res.status(201).json({ token, user });
  } catch (err) {
    if (err.code === "23505") {
      return res
        .status(409)
        .json({ error: "An account with that email already exists" });
    }
    console.error("Signup failed:", err.message);
    res.status(500).json({ error: "Signup failed" });
  }
});

app.post("/api/auth/login", requireDb, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }
  if (email.length > 254 || password.length > 200) {
    return res.status(400).json({ error: "Input is too long" });
  }

  try {
    const { rows } = await pool.query(
      "SELECT id, name, email, password_hash, created_at FROM users WHERE email = $1",
      [email]
    );
    const user = rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    await purgeExpiredSessions(user.id);
    const token = await createSession(user.id);
    delete user.password_hash;
    res.json({ token, user });
  } catch (err) {
    console.error("Login failed:", err.message);
    res.status(500).json({ error: "Login failed" });
  }
});

app.post("/api/auth/logout", requireDb, async (req, res) => {
  const token = bearerToken(req);
  if (token) {
    try {
      await pool.query("DELETE FROM sessions WHERE token = $1", [token]);
    } catch (err) {
      console.error("Logout failed:", err.message);
    }
  }
  res.json({ ok: true });
});

app.get("/api/auth/me", requireDb, (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Not authenticated" });
  res.json({ user: req.user });
});

/* ------------------------------------------------------------------ *
 * Chat history
 * ------------------------------------------------------------------ */
app.get("/api/chats", requireDb, requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id,
              c.user_prompt,
              c.created_at,
              COALESCE(
                json_agg(
                  json_build_object(
                    'box',       r.box_label,
                    'provider',  r.provider,
                    'model',     r.model,
                    'text',      r.response_text,
                    'status',    r.status,
                    'error',     r.error_message,
                    'latencyMs', r.latency_ms
                  ) ORDER BY r.id
                ) FILTER (WHERE r.id IS NOT NULL),
                '[]'
              ) AS responses
         FROM chats c
         LEFT JOIN ai_responses r ON r.chat_id = c.id
        WHERE c.user_id = $1
        GROUP BY c.id
        ORDER BY c.created_at DESC
        LIMIT 50`,
      [req.user.id]
    );
    res.json({ chats: rows });
  } catch (err) {
    console.error("Failed to load chats:", err.message);
    res.status(500).json({ error: "Failed to load chat history" });
  }
});

app.post("/api/chats", requireDb, requireAuth, async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim();
  const responses = Array.isArray(req.body?.responses)
    ? req.body.responses
    : [];

  if (!prompt) {
    return res.status(400).json({ error: "prompt is required" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO chats (user_id, user_prompt)
       VALUES ($1, $2)
       RETURNING id, created_at`,
      [req.user.id, prompt]
    );
    const chatId = rows[0].id;

    for (const r of responses) {
      await client.query(
        `INSERT INTO ai_responses
           (chat_id, box_label, provider, model, response_text, status, error_message, latency_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          chatId,
          r.box || r.box_label || r.label || null,
          r.provider || null,
          r.model || null,
          r.text || r.response_text || null,
          r.status || "ok",
          r.error || r.error_message || null,
          Number.isFinite(r.latencyMs) ? r.latencyMs : null,
        ]
      );
    }

    await client.query("COMMIT");
    res.status(201).json({
      chat: { id: chatId, prompt, createdAt: rows[0].created_at },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Failed to save chat:", err.message);
    res.status(500).json({ error: "Failed to save chat" });
  } finally {
    client.release();
  }
});

app.delete("/api/chats", requireDb, requireAuth, async (req, res) => {
  try {
    await pool.query("DELETE FROM chats WHERE user_id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to clear chats:", err.message);
    res.status(500).json({ error: "Failed to clear chat history" });
  }
});

// Delete the account and everything owned by it (cascades to sessions/chats).
app.delete("/api/account", requireDb, requireAuth, async (req, res) => {
  try {
    await pool.query("DELETE FROM users WHERE id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to delete account:", err.message);
    res.status(500).json({ error: "Failed to delete account" });
  }
});

/* ------------------------------------------------------------------ *
 * Section data: activity log, bookmarks, per-section overview
 * ------------------------------------------------------------------ */
// Log an event from any section (view / search / complete / save ...).
app.post("/api/activity", requireDb, requireAuth, async (req, res) => {
  const body = req.body || {};
  const section = String(body.section || "").trim().toLowerCase();
  const action = String(body.action || "").trim().toLowerCase();
  if (!section || !action) {
    return res.status(400).json({ error: "section and action are required" });
  }
  if (section.length > 40 || action.length > 40) {
    return res.status(400).json({ error: "section or action is too long" });
  }
  const refId = body.refId != null ? String(body.refId).slice(0, 200) : null;
  const title = body.title != null ? String(body.title).slice(0, 500) : null;
  const meta = body.meta && typeof body.meta === "object" ? body.meta : null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO activity (user_id, section, action, ref_id, title, meta)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, created_at`,
      [req.user.id, section, action, refId, title, meta]
    );
    res.status(201).json({ ok: true, activity: rows[0] });
  } catch (err) {
    console.error("Failed to log activity:", err.message);
    res.status(500).json({ error: "Failed to log activity" });
  }
});

app.get("/api/activity", requireDb, requireAuth, async (req, res) => {
  const section = String(req.query.section || "").trim().toLowerCase();
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const params = [req.user.id];
  let where = "user_id = $1";
  if (section) {
    params.push(section);
    where += ` AND section = $${params.length}`;
  }
  params.push(limit);
  try {
    const { rows } = await pool.query(
      `SELECT id, section, action, ref_id, title, meta, created_at
         FROM activity
        WHERE ${where}
        ORDER BY created_at DESC
        LIMIT $${params.length}`,
      params
    );
    res.json({ activities: rows });
  } catch (err) {
    console.error("Failed to load activity:", err.message);
    res.status(500).json({ error: "Failed to load activity" });
  }
});

app.delete("/api/activity", requireDb, requireAuth, async (req, res) => {
  const section = String(req.query.section || "").trim().toLowerCase();
  try {
    if (section) {
      await pool.query("DELETE FROM activity WHERE user_id = $1 AND section = $2", [
        req.user.id,
        section,
      ]);
    } else {
      await pool.query("DELETE FROM activity WHERE user_id = $1", [req.user.id]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to clear activity:", err.message);
    res.status(500).json({ error: "Failed to clear activity" });
  }
});

app.get("/api/bookmarks", requireDb, requireAuth, async (req, res) => {
  const section = String(req.query.section || "").trim().toLowerCase();
  const params = [req.user.id];
  let where = "user_id = $1";
  if (section) {
    params.push(section);
    where += ` AND section = $${params.length}`;
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, section, ref_id, title, subtitle, image, url, created_at
         FROM bookmarks
        WHERE ${where}
        ORDER BY created_at DESC`,
      params
    );
    res.json({ bookmarks: rows });
  } catch (err) {
    console.error("Failed to load bookmarks:", err.message);
    res.status(500).json({ error: "Failed to load bookmarks" });
  }
});

app.post("/api/bookmarks", requireDb, requireAuth, async (req, res) => {
  const body = req.body || {};
  const section = String(body.section || "").trim().toLowerCase();
  const refId = String(body.refId || "").trim().slice(0, 200);
  const title = String(body.title || "").trim().slice(0, 500);
  if (!section || !refId || !title) {
    return res
      .status(400)
      .json({ error: "section, refId and title are required" });
  }
  if (section.length > 40) {
    return res.status(400).json({ error: "section is too long" });
  }
  const subtitle = body.subtitle ? String(body.subtitle).slice(0, 500) : null;
  const image = body.image ? String(body.image).slice(0, 1000) : null;
  const url = body.url ? String(body.url).slice(0, 1000) : null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO bookmarks (user_id, section, ref_id, title, subtitle, image, url)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, section, ref_id)
       DO UPDATE SET title = EXCLUDED.title,
                     subtitle = EXCLUDED.subtitle,
                     image = EXCLUDED.image,
                     url = EXCLUDED.url
       RETURNING id, section, ref_id, title, subtitle, image, url, created_at`,
      [req.user.id, section, refId, title, subtitle, image, url]
    );
    res.status(201).json({ ok: true, bookmark: rows[0] });
  } catch (err) {
    console.error("Failed to save bookmark:", err.message);
    res.status(500).json({ error: "Failed to save bookmark" });
  }
});

app.delete("/api/bookmarks", requireDb, requireAuth, async (req, res) => {
  const section = String(req.query.section || "").trim().toLowerCase();
  const refId = String(req.query.refId || "").trim();
  if (!section || !refId) {
    return res.status(400).json({ error: "section and refId are required" });
  }
  try {
    await pool.query(
      "DELETE FROM bookmarks WHERE user_id = $1 AND section = $2 AND ref_id = $3",
      [req.user.id, section, refId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to delete bookmark:", err.message);
    res.status(500).json({ error: "Failed to delete bookmark" });
  }
});

// Best quiz score per module (from the activity log).
app.get("/api/quiz/best", requireDb, requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ref_id,
              MAX(CASE WHEN meta->>'score' ~ '^[0-9]+$' THEN (meta->>'score')::int END) AS best,
              MAX(CASE WHEN meta->>'total' ~ '^[0-9]+$' THEN (meta->>'total')::int END) AS total,
              COUNT(*)::int              AS attempts
         FROM activity
        WHERE user_id = $1 AND section = 'quiz' AND action = 'complete'
        GROUP BY ref_id`,
      [req.user.id]
    );
    const best = {};
    rows.forEach((r) => {
      best[r.ref_id] = { best: r.best, total: r.total, attempts: r.attempts };
    });
    res.json({ best });
  } catch (err) {
    console.error("Failed to load quiz scores:", err.message);
    res.status(500).json({ error: "Failed to load quiz scores" });
  }
});

// One call for the profile dashboard: counts + quiz best.
app.get("/api/overview", requireDb, requireAuth, async (req, res) => {
  try {
    const [bookmarks, activity, quiz] = await Promise.all([
      pool.query(
        `SELECT section, COUNT(*)::int AS count
           FROM bookmarks WHERE user_id = $1 GROUP BY section`,
        [req.user.id]
      ),
      pool.query(
        `SELECT section, COUNT(*)::int AS count
           FROM activity WHERE user_id = $1 GROUP BY section`,
        [req.user.id]
      ),
      pool.query(
        `SELECT ref_id,
                MAX(CASE WHEN meta->>'score' ~ '^[0-9]+$' THEN (meta->>'score')::int END) AS best,
                MAX(CASE WHEN meta->>'total' ~ '^[0-9]+$' THEN (meta->>'total')::int END) AS total
           FROM activity
          WHERE user_id = $1 AND section = 'quiz' AND action = 'complete'
          GROUP BY ref_id ORDER BY ref_id`,
        [req.user.id]
      ),
    ]);
    const counts = {};
    bookmarks.rows.forEach((r) => {
      counts[r.section] = { ...(counts[r.section] || {}), bookmarks: r.count };
    });
    activity.rows.forEach((r) => {
      counts[r.section] = { ...(counts[r.section] || {}), activity: r.count };
    });
    res.json({ counts, quizBest: quiz.rows });
  } catch (err) {
    console.error("Failed to load overview:", err.message);
    res.status(500).json({ error: "Failed to load overview" });
  }
});

/* ------------------------------------------------------------------ *
 * AI chat providers (OpenAI-compatible chat completions, free-tier)
 * ------------------------------------------------------------------ */
const PROVIDERS = {
  groq: {
    label: "Groq",
    url: process.env.GROQ_API_URL || "https://api.groq.com/openai/v1/chat/completions",
    keyEnv: "GROQ_API_KEY",
    model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
  },
  openrouter: {
    label: "OpenRouter",
    url:
      process.env.OPENROUTER_API_URL ||
      "https://openrouter.ai/api/v1/chat/completions",
    keyEnv: "OPENROUTER_API_KEY",
    model: process.env.OPENROUTER_MODEL || "openrouter/free",
    headers: {
      "HTTP-Referer": process.env.OPENROUTER_SITE_URL || "http://localhost:3000",
      "X-Title": process.env.OPENROUTER_SITE_NAME || "AIVORA",
    },
  },
  cerebras: {
    label: "Cerebras",
    url:
      process.env.CEREBRAS_API_URL || "https://api.cerebras.ai/v1/chat/completions",
    keyEnv: "CEREBRAS_API_KEY",
    model: process.env.CEREBRAS_MODEL || "gpt-oss-120b",
  },
};

/* ------------------------------------------------------------------ *
 * Local LLM (Ollama)
 * All answer generation is routed through the shared ./ollamaService
 * module (model llama3.2:1b at OLLAMA_API_URL). Configure it with
 * OLLAMA_API_URL / OLLAMA_MODEL / OLLAMA_TIMEOUT_MS (see .env).
 * ------------------------------------------------------------------ */

// Keep the three General cards distinct even though every request runs on the
// same local model, by giving each provider a slightly different system tone.
const PROVIDER_STYLES = {
  groq: "Answer in a concise, clear and direct style.",
  openrouter: "Answer in an exploratory style that weighs multiple angles.",
  cerebras: "Answer in a methodical, step-by-step style.",
};

const DEFAULT_SYSTEM =
  "You are a helpful, accurate AI assistant. Follow the instructions in the " +
  "user message and answer directly.";

/* Split a section prompt into a system instruction and the user message.
   The frontend builds prompts as "<system framing>\n\nUser: <prompt>", while
   the CSV/text analysis prompts start with "You are the Analyst model." and
   carry their own data. A default system prompt is used when neither form
   matches, so every AI section talks to Ollama with a real system role. */
function splitSystemPrompt(fullPrompt) {
  const text = String(fullPrompt == null ? "" : fullPrompt);
  const marker = "\n\nUser:";
  const idx = text.lastIndexOf(marker);
  if (idx !== -1) {
    return {
      system: text.slice(0, idx).trim(),
      user: text.slice(idx + marker.length).trim(),
    };
  }
  const roleMatch = text.match(/^(You are the [A-Za-z]+ model\.[\s\S]*?)(?:\n\n|$)/);
  if (roleMatch) {
    return {
      system: roleMatch[1].trim(),
      user: text.slice(roleMatch[1].length).trim() || text.trim(),
    };
  }
  return { system: DEFAULT_SYSTEM, user: text.trim() };
}

/* ------------------------------------------------------------------ *
 * Offline fallback engine
 * When a provider has no API key (or the upstream call fails) the app
 * still answers using a built-in structured engine, so every section
 * works out of the box. Configure real keys to get live model answers.
 * ------------------------------------------------------------------ */
const OFFLINE_MODEL = "aivora-offline";

const OFFLINE_STYLES = {
  groq: { label: "Concise", intro: "Here is a clear, balanced answer." },
  openrouter: {
    label: "Exploratory",
    intro: "Let's consider this from a few angles.",
  },
  cerebras: {
    label: "Step-by-step",
    intro: "Working through this methodically.",
  },
};

function extractUserMessage(prompt) {
  const match = String(prompt).match(/User(?: request)?:\s*([\s\S]*)$/i);
  return (match ? match[1] : String(prompt)).trim();
}

function detectFence(prompt) {
  const match = String(prompt).match(/fenced\s+```(\w+)\s+code blocks/i);
  return match ? match[1] : "js";
}

function safeArithmetic(text) {
  const cleaned = String(text)
    .toLowerCase()
    .replace(/what(?:'s| is)|calculate|compute|evaluate|equals?|=|\?/g, " ")
    .trim();
  if (!cleaned || !/^[\d\s+\-*/().%]+$/.test(cleaned) || !/\d/.test(cleaned)) {
    return null;
  }
  try {
    const value = Function(`"use strict"; return (${cleaned});`)();
    if (typeof value === "number" && Number.isFinite(value)) {
      return Number.isInteger(value) ? value : Number(value.toFixed(6));
    }
  } catch {
    /* not a valid arithmetic expression */
  }
  return null;
}

function offlineGreeting() {
  return [
    "Hello! I'm the built-in AIVORA offline assistant.",
    "",
    "I can help with:",
    "- General explanations and reasoning frameworks",
    '- Simple calculations (e.g. "what is 12 * (3 + 4)")',
    "- Code structure and step-by-step guidance",
    "- Creative drafts (stories, blogs, emails, captions)",
    "",
    "Add a Groq, OpenRouter or Cerebras API key in .env to get full live model answers.",
  ].join("\n");
}

function offlineGeneralAnswer(question, style) {
  return [
    style.intro,
    "",
    `Question: ${question}`,
    "",
    "1. What this is really asking",
    `   - The core request is: ${question}`,
    "",
    "2. How to approach it",
    "   - Clarify the exact outcome you want.",
    "   - Separate what you already know from what is uncertain.",
    "   - Start from the simplest explanation, then add detail.",
    "",
    "3. Suggested next steps",
    "   - Break the problem into smaller, answerable parts.",
    "   - Check the key facts against a primary source.",
    "   - Compare at least two options before deciding.",
    "",
    "Note: this is the built-in offline assistant, so it provides a reasoning framework rather than live model knowledge. Add an API key in .env for full answers.",
  ].join("\n");
}

function offlineCodeAnswer(question, style, fence) {
  const lang = fence && fence !== "text" ? fence : "js";
  return [
    style.intro,
    "",
    `Task: ${question}`,
    "",
    "1. Plan",
    "   - Define the inputs, outputs and edge cases.",
    "   - Split the work into small, testable functions.",
    "   - Validate inputs and handle errors explicitly.",
    "",
    "2. Starter code",
    `\`\`\`${lang}`,
    "function solve(input) {",
    "  if (input == null) {",
    "    throw new Error('input is required');",
    "  }",
    "  return input;",
    "}",
    "```",
    "",
    "3. Next steps",
    "   - Add unit tests for normal and edge cases.",
    "   - Check performance for large inputs.",
    "",
    "Note: offline assistant. Add an API key in .env for a full, tailored solution.",
  ].join("\n");
}

function offlineCreativeAnswer(question, style, format) {
  const fmt = String(format || "story").toLowerCase();
  const lines = [style.intro, "", `Prompt: ${question}`, ""];
  if (fmt.includes("blog")) {
    lines.push(
      `Title: ${question}`,
      "",
      "Opening",
      `Start with a hook about "${question}" and why it matters to the reader.`,
      "",
      "Main points",
      "- Point 1: the context and the problem.",
      "- Point 2: the key insight or approach.",
      "- Point 3: a concrete example.",
      "",
      "Closing",
      "End with a short, memorable takeaway and a call to action."
    );
  } else if (fmt.includes("email")) {
    lines.push(
      `Subject: ${question}`,
      "",
      "Hi [Name],",
      "",
      `I'm writing about: ${question}. [One sentence of context.]`,
      "",
      "[What you need or what you are offering, in two short sentences.]",
      "",
      "Thanks,",
      "[Your name]"
    );
  } else if (fmt.includes("caption")) {
    lines.push(
      "Caption options:",
      `1. "${question}" \u2014 make today count.`,
      "2. Chasing moments like this.",
      `3. ${question}. Simple as that.`,
      "",
      "Pick the tone that matches your platform and add 3-5 relevant hashtags."
    );
  } else {
    lines.push(
      `Title: ${question}`,
      "",
      `It began the way most strange days do \u2014 quietly. ${question} was not the plan, but it became the whole story.`,
      "",
      "[Develop the scene: who is involved, what they want, and what stands in the way.]",
      "",
      "[Raise the tension, then let the character make a choice.]",
      "",
      "[Resolve the moment and land on an image the reader will remember.]"
    );
  }
  lines.push(
    "",
    "Note: offline draft. Add an API key in .env for a full, polished piece."
  );
  return lines.join("\n");
}

function offlineAnalystAnswer(question, style) {
  return [
    style.intro,
    "",
    `Question: ${question}`,
    "",
    "1. Define the question",
    "   - State exactly what needs to be decided or explained.",
    "",
    "2. Identify the inputs",
    "   - List the relevant variables, numbers or facts.",
    "   - Note assumptions and missing information.",
    "",
    "3. Compare and reason",
    "   - Weigh each option against the goal.",
    "   - Look for patterns, outliers and trade-offs.",
    "",
    "4. Conclusion",
    "   - Give the most defensible answer and its limits.",
    "",
    "Note: offline assistant. Add an API key in .env for data-backed analysis.",
  ].join("\n");
}

function offlineCsvInsight(prompt) {
  const rows = (prompt.match(/Rows:\s*(\d+)/) || [])[1] || "?";
  const colMatch = prompt.match(/Columns\s*\((\d+)\):\s*\n([\s\S]*?)\n\n/);
  const colCount = colMatch ? colMatch[1] : "?";
  const colLines = colMatch ? colMatch[2].trim().split("\n") : [];
  const columns = colLines
    .map((line) => (line.match(/^- (.+?):/) || [])[1])
    .filter(Boolean);
  const numbers = colLines.filter((line) => /:\s*number/.test(line));
  const texts = colLines.filter((line) => /:\s*text/.test(line));
  const out = [
    "Structure",
    `This dataset has ${rows} rows and ${colCount} columns: ${
      columns.join(", ") || "n/a"
    }.`,
  ];
  if (numbers.length) out.push(`Numeric fields: ${numbers.length}.`);
  if (texts.length) out.push(`Categorical/text fields: ${texts.length}.`);
  out.push(
    "",
    "Data quality",
    "- Check columns with missing values before drawing conclusions.",
    "- Watch for inconsistent categories and mixed types in text columns.",
    "",
    "Insights"
  );
  if (numbers.length) {
    numbers.slice(0, 3).forEach((line) => out.push(`- ${line.replace(/^- /, "")}`));
  } else {
    out.push("- Compare the most frequent categories to find dominant groups.");
  }
  out.push(
    "",
    "Note: offline analysis generated from the detected structure. Add an API key in .env for deeper AI insights."
  );
  return out.join("\n");
}

function offlineTextInsight(prompt) {
  const chars = (prompt.match(/Characters:\s*(\d+)/) || [])[1] || "?";
  const words = (prompt.match(/Words:\s*(\d+)/) || [])[1] || "?";
  const lines = (prompt.match(/Lines:\s*(\d+)/) || [])[1] || "?";
  return [
    "Structure",
    `The document contains about ${words} words across ${lines} lines (${chars} characters).`,
    "",
    "Data quality",
    "- Confirm the preview reflects the whole document.",
    "- Note any unclear sections, tables or abbreviations.",
    "",
    "Insights",
    "- Identify the main subject and the key points.",
    "- Summarise each section in one line.",
    "- Flag anything ambiguous for follow-up.",
    "",
    "Note: offline analysis. Add an API key in .env for a full AI summary.",
  ].join("\n");
}

function extractAnswerBlocks(prompt) {
  const blocks = [];
  const re =
    /AI response (\d+) \(([^)]*)\):\n([\s\S]*?)(?=\n\nAI response \d+ \([^)]*\):|$)/g;
  let match;
  while ((match = re.exec(prompt))) {
    blocks.push({
      index: Number(match[1]),
      provider: match[2].trim(),
      text: match[3].trim(),
    });
  }
  return blocks;
}

function answerScore(text) {
  const words = (text.match(/\w+/g) || []).length;
  const bullets = (text.match(/^\s*[-*\d]/gm) || []).length;
  const code = (text.match(/```/g) || []).length;
  return words + bullets * 4 + code * 25;
}

function offlineCompare(prompt, wantBest) {
  const qMatch = prompt.match(/answers to the question "([\s\S]*?)"/);
  const question = qMatch ? qMatch[1] : "the question";
  const blocks = extractAnswerBlocks(prompt).filter((b) => b.text);
  if (!blocks.length) {
    return offlineGeneralAnswer(question, OFFLINE_STYLES.groq);
  }
  const ranked = [...blocks].sort(
    (a, b) => answerScore(b.text) - answerScore(a.text)
  );
  const best = ranked[0];
  if (wantBest) {
    return [
      "Best answer",
      "",
      best.text,
      "",
      `Selected as the strongest of the three because it is the most complete (chosen from AI response ${best.index}).`,
    ].join("\n");
  }
  const lines = ["Comparison answer", "", `Question: ${question}`, ""];
  blocks.forEach((b) => {
    const words = (b.text.match(/\w+/g) || []).length;
    lines.push(`- AI response ${b.index} (${b.provider}): ~${words} words.`);
  });
  lines.push(
    "",
    `The responses agree on the main point and differ mainly in depth and style. AI response ${best.index} (${best.provider}) is the most detailed.`
  );
  return lines.join("\n");
}

function offlineComplete(providerName, prompt) {
  const text = String(prompt || "");
  const style = OFFLINE_STYLES[providerName] || OFFLINE_STYLES.groq;
  let reply;
  if (/Compare the following AI answers/i.test(text)) {
    reply = offlineCompare(text, false);
  } else if (/write the single best, final answer/i.test(text)) {
    reply = offlineCompare(text, true);
  } else if (/Analyze the following tabular dataset/i.test(text)) {
    reply = offlineCsvInsight(text);
  } else if (/Analyze the following document/i.test(text)) {
    reply = offlineTextInsight(text);
  } else {
    const roleMatch = text.match(/You are the (\w+) model/i);
    const role = roleMatch ? roleMatch[1].toLowerCase() : "";
    const question = extractUserMessage(text);
    const math = safeArithmetic(question);
    const formatMatch = text.match(/Produce a (story|blog|email|caption)/i);
    const format = formatMatch ? formatMatch[1] : "";
    if (math !== null) {
      reply = `${style.intro}\n\n${question} = ${math}\n\nComputed locally, so this result is exact.`;
    } else if (
      /^\s*(hi|hello|hey|yo|good (morning|afternoon|evening))\b/i.test(question)
    ) {
      reply = offlineGreeting();
    } else if (
      role === "coder" ||
      (!role &&
        /code|function|program|debug|bug|error|class|script|implement|api\b/i.test(
          question
        ))
    ) {
      reply = offlineCodeAnswer(question, style, detectFence(text));
    } else if (role === "creative" || format) {
      reply = offlineCreativeAnswer(question, style, format);
    } else if (role === "analyst") {
      reply = offlineAnalystAnswer(question, style);
    } else {
      reply = offlineGeneralAnswer(question, style);
    }
  }
  return { reply, provider: providerName, model: OFFLINE_MODEL, offline: true };
}

/* Send a single request through the shared Ollama service and return
   { reply, provider, model }. The section prompt is split into a system
   instruction and the user message so the model receives a real system role.
   Falls back to the offline engine when Ollama is unreachable or errors. */
async function chatComplete(providerName, prompt) {
  const provider = PROVIDERS[providerName];
  if (!provider) {
    const err = new Error(`Unknown provider "${providerName}"`);
    err.status = 400;
    err.available = Object.keys(PROVIDERS);
    throw err;
  }

  const { system, user } = splitSystemPrompt(prompt);
  const style = PROVIDER_STYLES[providerName] || "";
  const systemPrompt = [system, style].filter(Boolean).join(" ");

  try {
    const result = await ollama.chat({
      system: systemPrompt,
      prompt: user,
      temperature: 0.7,
    });
    return { reply: result.reply, provider: "ollama", model: result.model };
  } catch (err) {
    console.warn(`Ollama unavailable (${err.message}) - using offline answer`);
    const fallback = offlineComplete(providerName, prompt);
    fallback.fallbackReason = err.message;
    return fallback;
  }
}

// Chat endpoint: accepts { prompt } and an optional { provider } label. Every
// section is answered by the shared Ollama service; provider only selects the
// system-prompt tone (groq | openrouter | cerebras). Kept for frontend compat.
app.post("/api/chat", async (req, res) => {
  const body = req.body || {};
  const prompt = (body.prompt || "").trim();
  const providerName = String(body.provider || "groq").toLowerCase();

  if (!prompt) {
    return res.status(400).json({ error: "prompt is required" });
  }
  if (prompt.length > 20000) {
    return res.status(413).json({ error: "Prompt is too long (max 20000 characters)" });
  }

  try {
    const result = await chatComplete(providerName, prompt);
    res.json(result);
  } catch (err) {
    res
      .status(err.status || 502)
      .json({ error: err.message, ...(err.detail ? { detail: err.detail } : {}) });
  }
});

// Reports whether the local Ollama service is reachable.
app.get("/api/ai/health", async (req, res) => {
  const status = await ollama.health();
  res.json({
    provider: "ollama",
    model: status.model,
    endpoint: status.url,
    reachable: status.ok,
  });
});

// Executes a code snippet and returns its output. Uses the shared ./codeRunner
// service: temp dir, hard timeout, output cap, then cleanup. Language support
// depends on the runtimes installed on this host; a missing runtime is reported
// gracefully. See codeRunner.js for the security notes before exposing publicly.
app.post("/api/run", async (req, res) => {
  const body = req.body || {};
  const language = typeof body.language === "string" ? body.language : "auto";
  const code = typeof body.code === "string" ? body.code : "";
  const stdin = typeof body.stdin === "string" ? body.stdin : "";
  const timeoutMs = Number(body.timeoutMs) || undefined;

  if (!code.trim()) {
    return res.status(400).json({ error: "No code provided" });
  }
  if (code.length > 100000) {
    return res.status(413).json({ error: "Code is too long (max 100000 characters)" });
  }

  try {
    const result = await codeRunner.run({ language, code, stdin, timeoutMs });
    res.json(result);
  } catch (err) {
    console.error("Code run failed:", err.message);
    res.status(500).json({ error: "Running the code failed", detail: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * Data analysis (text / CSV upload -> structure, insights, charts)
 * ------------------------------------------------------------------ */
const MAX_UPLOAD_BYTES = 1024 * 1024; // 1 MB
const MAX_PARSE_ROWS = 5000;
const MAX_CHART_BARS = 12;

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

// Pick the delimiter that occurs most on the first non-empty line.
function pickDelimiter(line) {
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestCount = 0;
  for (const d of candidates) {
    const count = line.split(d).length - 1;
    if (count > bestCount) {
      bestCount = count;
      best = d;
    }
  }
  return best;
}

function detectKind(filename, content) {
  const lower = String(filename || "").toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".txt")) return "text";
  const lines = content.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length >= 2) {
    const delimiter = pickDelimiter(lines[0]);
    const cols = splitDelimited(lines[0], delimiter).length;
    if (cols >= 2) return "csv";
  }
  return "text";
}

// Minimal RFC-4180-ish parser: supports quoted fields and escaped quotes.
function splitDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const NUMBER_RE = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function inferType(values) {
  const filled = values.filter((v) => v !== "" && v != null);
  if (!filled.length) return "empty";
  if (filled.every((v) => NUMBER_RE.test(String(v).trim()))) return "number";
  if (filled.every((v) => DATE_RE.test(String(v).trim()))) return "date";
  return "text";
}

function summarizeColumn(name, values) {
  const type = inferType(values);
  const meta = {
    name,
    type,
    count: values.length,
    missing: values.filter((v) => v === "" || v == null).length,
    unique: new Set(values.filter((v) => v !== "")).size,
  };
  if (type === "number") {
    const nums = values.map(Number).filter((n) => Number.isFinite(n));
    if (nums.length) {
      const sum = nums.reduce((a, b) => a + b, 0);
      meta.min = +Math.min(...nums).toFixed(2);
      meta.max = +Math.max(...nums).toFixed(2);
      meta.mean = +(sum / nums.length).toFixed(2);
      meta.sum = +sum.toFixed(2);
    }
  } else if (type === "text") {
    const counts = new Map();
    values.forEach((v) => {
      if (v !== "") counts.set(v, (counts.get(v) || 0) + 1);
    });
    meta.top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([value, count]) => ({ value, count }));
  }
  return meta;
}

function buildCsvCharts(columns, columnMetas, rows) {
  const charts = [];
  const catMeta = columnMetas.find(
    (c) => (c.type === "text" || c.type === "date") && c.unique > 1 && c.unique <= 50
  );
  const numMetas = columnMetas.filter((c) => c.type === "number");

  if (catMeta && numMetas.length) {
    const catIndex = columns.indexOf(catMeta.name);
    for (const num of numMetas.slice(0, 2)) {
      const numIndex = columns.indexOf(num.name);
      const groups = new Map();
      rows.forEach((r) => {
        const key = r[catIndex] || "(blank)";
        const value = Number(r[numIndex]);
        if (!Number.isFinite(value)) return;
        const entry = groups.get(key) || { sum: 0, count: 0 };
        entry.sum += value;
        entry.count += 1;
        groups.set(key, entry);
      });
      const points = [...groups.entries()]
        .map(([label, g]) => ({ label, value: +(g.sum / g.count).toFixed(2) }))
        .sort((a, b) => b.value - a.value)
        .slice(0, MAX_CHART_BARS);
      if (points.length >= 2) {
        charts.push({
          type: "bar",
          title: `${num.name} by ${catMeta.name} (avg)`,
          labels: points.map((p) => p.label),
          values: points.map((p) => p.value),
        });
      }
    }
  }

  if (!charts.length && numMetas.length) {
    const num = numMetas[0];
    const numIndex = columns.indexOf(num.name);
    const nums = rows
      .map((r) => Number(r[numIndex]))
      .filter((n) => Number.isFinite(n));
    if (nums.length) {
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      const bins = 8;
      const size = (max - min) / bins || 1;
      const buckets = new Array(bins).fill(0);
      nums.forEach((n) => {
        const idx = Math.min(bins - 1, Math.floor((n - min) / size));
        buckets[idx] += 1;
      });
      charts.push({
        type: "bar",
        title: `${num.name} distribution`,
        labels: buckets.map(
          (_, i) => `${(min + i * size).toFixed(0)}`
        ),
        values: buckets,
      });
    }
  }

  return charts;
}

function textStats(text) {
  const words = text.toLowerCase().match(/[a-z0-9']+/g) || [];
  const stop = new Set([
    "the", "and", "for", "are", "but", "not", "you", "all", "any", "can",
    "her", "was", "one", "our", "out", "day", "get", "has", "him", "his",
    "how", "its", "new", "now", "old", "see", "two", "way", "who", "boy",
    "did", "its", "let", "put", "say", "she", "too", "use", "that", "with",
    "this", "have", "from", "they", "will", "your", "when", "what", "into",
    "than", "then", "them", "were", "been", "some", "over", "more", "very",
  ]);
  const counts = new Map();
  words.forEach((w) => {
    if (w.length < 3 || stop.has(w)) return;
    counts.set(w, (counts.get(w) || 0) + 1);
  });
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CHART_BARS);
  return {
    chars: text.length,
    words: words.length,
    lines: text.split(/\r?\n/).length,
    top,
  };
}

function buildCsvAiPrompt(filename, columns, columnMetas, rows) {
  const describe = columnMetas
    .map((c) => {
      if (c.type === "number") {
        return `- ${c.name}: number (min ${c.min}, max ${c.max}, mean ${c.mean})`;
      }
      if (c.type === "text") {
        const top = (c.top || [])
          .slice(0, 3)
          .map((t) => `${t.value} (${t.count})`)
          .join(", ");
        return `- ${c.name}: text, ${c.unique} unique${top ? `; top: ${top}` : ""}`;
      }
      return `- ${c.name}: ${c.type}`;
    })
    .join("\n");

  const sample = rows
    .slice(0, 8)
    .map((r) => r.join(", "))
    .join("\n");

  return (
    `You are the Analyst model. Analyze the following tabular dataset ` +
    `"${filename || "pasted data"}".\n\n` +
    `Rows: ${rows.length}\nColumns (${columns.length}):\n${describe}\n\n` +
    `Sample rows (header first):\n${columns.join(", ")}\n${sample}\n\n` +
    `Respond with short sections:\n` +
    `1) Structure: what this dataset is and its key fields.\n` +
    `2) Data quality: notable issues (missing values, odd ranges).\n` +
    `3) Insights: 3-5 concrete observations.\n` +
    `Keep it concise and avoid markdown tables.`
  );
}

function buildTextAiPrompt(text) {
  const stats = textStats(text);
  const preview = text.slice(0, 1800);
  return (
    `You are the Analyst model. Analyze the following document.\n\n` +
    `Characters: ${stats.chars}, Words: ${stats.words}, Lines: ${stats.lines}\n\n` +
    `Content preview:\n"""\n${preview}\n"""\n\n` +
    `Respond with short sections:\n` +
    `1) Structure: how the text is organised and the main fields/entities.\n` +
    `2) Data quality: anything ambiguous or missing.\n` +
    `3) Insights: 3-5 concrete observations.\n` +
    `Keep it concise.`
  );
}

app.post("/api/analyze", async (req, res) => {
  const body = req.body || {};
  const filename = typeof body.filename === "string" ? body.filename : "";
  const providerName = String(body.provider || "groq").toLowerCase();

  let content = typeof body.content === "string" ? body.content : "";
  if (!content && typeof body.text === "string") content = body.text;

  if (!content.trim()) {
    return res.status(400).json({ error: "No data provided" });
  }

  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_UPLOAD_BYTES) {
    return res.status(413).json({
      error: `File is too large (${formatBytes(bytes)}). Maximum is 1 MB.`,
      bytes,
      maxBytes: MAX_UPLOAD_BYTES,
    });
  }

  const kind = detectKind(filename, content);

  try {
    if (kind === "csv") {
      const delimiter = pickDelimiter(
        content.split(/\r?\n/).find((l) => l.trim()) || ""
      );
      let table = splitDelimited(content, delimiter).filter(
        (r) => r.length && r.some((c) => c !== "")
      );
      let truncated = false;
      if (table.length > MAX_PARSE_ROWS + 1) {
        table = table.slice(0, MAX_PARSE_ROWS + 1);
        truncated = true;
      }
      if (table.length < 2) {
        return res.status(422).json({ error: "Could not detect CSV columns/rows" });
      }

      const header = table[0].map((h, i) => h.trim() || `Column ${i + 1}`);
      const dataRows = table.slice(1);
      const columnsMeta = header.map((name, i) =>
        summarizeColumn(name, dataRows.map((r) => (r[i] ?? "").trim()))
      );

      const chartData = buildCsvCharts(header, columnsMeta, dataRows);

      let insight = { reply: "", provider: providerName, model: "" };
      try {
        insight = await chatComplete(
          providerName,
          buildCsvAiPrompt(filename, header, columnsMeta, dataRows)
        );
      } catch (err) {
        insight = { reply: "", provider: providerName, model: "", error: err.message };
      }

      return res.json({
        type: "csv",
        filename: filename || null,
        bytes,
        delimiter,
        rows: dataRows.length,
        columns: columnsMeta,
        truncated,
        charts: chartData,
        insight,
        sample: dataRows
          .slice(0, 10)
          .map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]))),
      });
    }

    const stats = textStats(content);
    let insight = { reply: "", provider: providerName, model: "" };
    try {
      insight = await chatComplete(providerName, buildTextAiPrompt(content));
    } catch (err) {
      insight = { reply: "", provider: providerName, model: "", error: err.message };
    }

    const charts = stats.top.length
      ? [
          {
            type: "bar",
            title: "Most frequent words",
            labels: stats.top.map((t) => t[0]),
            values: stats.top.map((t) => t[1]),
          },
        ]
      : [];

    return res.json({
      type: "text",
      filename: filename || null,
      bytes,
      rows: stats.lines,
      text: {
        chars: stats.chars,
        words: stats.words,
        lines: stats.lines,
      },
      charts,
      insight,
    });
  } catch (err) {
    console.error("Analyze failed:", err.message);
    res.status(500).json({ error: "Analysis failed", detail: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * Entertainment catalog (free, keyless public APIs)
 *   movie / series  -> Cinemeta (Stremio addon)
 *   music / podcast -> Apple Music / Apple Podcasts RSS + iTunes Search
 *   game            -> FreeToGame
 *   book            -> Open Library
 * ------------------------------------------------------------------ */
// External API base URLs - configurable via .env (see .env for defaults).
const CINEMETA_BASE = process.env.CINEMETA_BASE || "https://v3-cinemeta.strem.io";
const APPLE_RSS =
  process.env.APPLE_RSS_BASE || "https://rss.applemarketingtools.com/api/v2/us";
const FREETOGAME_BASE =
  process.env.FREETOGAME_BASE || "https://www.freetogame.com/api";
const OPENLIBRARY_BASE =
  process.env.OPENLIBRARY_BASE || "https://openlibrary.org";
const OPENLIBRARY_COVERS =
  process.env.OPENLIBRARY_COVERS_BASE || "https://covers.openlibrary.org";
const ITUNES = process.env.ITUNES_BASE || "https://itunes.apple.com";
const META_POSTER_BASE =
  process.env.META_POSTER_BASE || "https://images.metahub.space";
const GOOGLE_NEWS_BASE =
  process.env.GOOGLE_NEWS_BASE || "https://news.google.com";
const NEWS_LOCALE = process.env.NEWS_LOCALE || "hl=en-US&gl=US&ceid=US:en";
const WIKIPEDIA_API_BASE =
  process.env.WIKIPEDIA_API_BASE || "https://en.wikipedia.org/api/rest_v1";
const META_POSTER = (id, size) =>
  `${META_POSTER_BASE}/poster/${size}/${id}/img`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Fetch JSON with a timeout and a couple of retries for flaky public APIs.
async function requestJson(url, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const upstream = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (upstream.ok) return await upstream.json();
      const err = new Error(`Upstream request failed (${upstream.status})`);
      err.status = upstream.status;
      err.retryable = upstream.status >= 500 || upstream.status === 429;
      lastErr = err;
    } catch (err) {
      err.retryable = true;
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
    if (!lastErr.retryable) break;
    if (i < attempts - 1) await sleep(500 * (i + 1));
  }
  throw lastErr;
}

// Fetch text (RSS/XML) with a timeout and retries.
async function requestText(url, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const upstream = await fetch(url, {
        headers: {
          Accept: "application/rss+xml, application/xml, text/xml, */*",
          "User-Agent": "AIVORA/1.0 (+http://localhost)",
        },
        signal: controller.signal,
      });
      if (upstream.ok) return await upstream.text();
      const err = new Error(`Upstream request failed (${upstream.status})`);
      err.status = upstream.status;
      err.retryable = upstream.status >= 500 || upstream.status === 429;
      lastErr = err;
    } catch (err) {
      err.retryable = true;
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
    if (!lastErr.retryable) break;
    if (i < attempts - 1) await sleep(500 * (i + 1));
  }
  throw lastErr;
}

const NEWS_SECTIONS = {
  top: "Top stories",
  world: "World",
  business: "Business",
  technology: "Technology",
  sports: "Sports",
  science: "Science",
  health: "Health",
  entertainment: "Entertainment",
};

const NEWS_PARAMS = NEWS_LOCALE;

function newsFeedUrl(section) {
  const base = `${GOOGLE_NEWS_BASE}/rss`;
  if (!section || section === "top") return `${base}?${NEWS_PARAMS}`;
  return `${base}/headlines/section/topic/${section.toUpperCase()}?${NEWS_PARAMS}`;
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function rssTag(block, tag) {
  const match = block.match(
    new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i")
  );
  return match ? match[1] : "";
}

function parseNewsItems(xml, label, chip = label, limit = 30) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = re.exec(xml)) && items.length < limit) {
    const block = match[1];
    const source = decodeEntities(rssTag(block, "source"));
    let title = decodeEntities(rssTag(block, "title"));
    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3)).trim();
    }
    const url = decodeEntities(rssTag(block, "link"));
    if (!title || !url) continue;
    items.push({
      title,
      source: source || "News",
      url,
      publishedAt: rssTag(block, "pubDate"),
      section: chip,
    });
  }
  return items;
}

function bigArtwork(url) {
  if (!url) return "";
  return String(url).replace(/\/\d+x\d+bb\.(jpg|jpeg|png)/i, "/600x600bb.$1");
}

function yearOf(value) {
  const match = String(value || "").match(/\d{4}/);
  return match ? match[0] : "";
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function mediaItem(overrides) {
  return Object.assign(
    {
      id: "",
      title: "",
      subtitle: "",
      image: "",
      year: "",
      rating: null,
      overview: "",
      tags: [],
      url: "",
      trailerKey: "",
      previewUrl: "",
    },
    overrides
  );
}

/* --- Cinemeta (movie + series) --- */
function mapCinemeta(meta) {
  if (!meta || !meta.id) return null;
  const id = meta.imdb_id || meta.id;
  const trailer =
    (Array.isArray(meta.trailerStreams) &&
      meta.trailerStreams[0] &&
      meta.trailerStreams[0].ytId) ||
    (Array.isArray(meta.trailers) && meta.trailers[0] && meta.trailers[0].source) ||
    "";
  const ratingFromLinks = Array.isArray(meta.links)
    ? (meta.links.find((l) => l.category === "imdb") || {}).name
    : "";
  const rating = parseFloat(meta.imdbRating || ratingFromLinks);
  return mediaItem({
    id,
    title: meta.name || "",
    image: META_POSTER(id, "medium"),
    year: meta.releaseInfo || meta.year || "",
    rating: Number.isFinite(rating) ? rating : null,
    overview: meta.description || "",
    tags: (meta.genres || meta.genre || []).slice(0, 4),
    url: `https://www.imdb.com/title/${id}/`,
    trailerKey: trailer || "",
  });
}

async function cinemetaList(type, query) {
  if (query) {
    const data = await requestJson(
      `${CINEMETA_BASE}/catalog/${type}/top/search=${encodeURIComponent(query)}.json`
    );
    const metas = (data.metas || []).slice(0, 12);
    const detailed = await Promise.all(
      metas.map(async (m) => {
        try {
          const r = await requestJson(`${CINEMETA_BASE}/meta/${type}/${m.id}.json`);
          return r.meta || m;
        } catch {
          return m;
        }
      })
    );
    return detailed.map(mapCinemeta).filter(Boolean);
  }
  const data = await requestJson(`${CINEMETA_BASE}/catalog/${type}/top.json`);
  return (data.metas || []).map(mapCinemeta).filter(Boolean);
}

async function cinemetaDetail(type, id) {
  const data = await requestJson(
    `${CINEMETA_BASE}/meta/${type}/${encodeURIComponent(id)}.json`
  );
  return mapCinemeta(data.meta || {});
}

/* --- Music (Apple Music RSS + iTunes Search) --- */
function mapSong(song) {
  return mediaItem({
    id: String(song.id || ""),
    title: song.name || "",
    subtitle: song.artistName || "",
    image: bigArtwork(song.artworkUrl100),
    year: yearOf(song.releaseDate),
    tags: song.genre ? [song.genre] : [],
    url: song.url || "",
  });
}

async function musicList(query) {
  if (query) {
    const data = await requestJson(
      `${ITUNES}/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=24`
    );
    return (data.results || [])
      .map((s) =>
        mapSong({
          id: s.trackId,
          name: s.trackName,
          artistName: s.artistName,
          artworkUrl100: s.artworkUrl100,
          releaseDate: s.releaseDate,
          genre: s.primaryGenreName,
          url: s.trackViewUrl,
        })
      )
      .filter((x) => x.id);
  }
  const data = await requestJson(`${APPLE_RSS}/music/most-played/25/songs.json`);
  const results = (data.feed && data.feed.results) || [];
  return results.map(mapSong).filter((x) => x.id);
}

async function musicDetail(id) {
  const data = await requestJson(
    `${ITUNES}/lookup?id=${encodeURIComponent(id)}&entity=song`
  );
  const s = (data.results || [])[0];
  if (!s) return null;
  const item = mapSong({
    id: s.trackId,
    name: s.trackName,
    artistName: s.artistName,
    artworkUrl100: s.artworkUrl100,
    releaseDate: s.releaseDate,
    genre: s.primaryGenreName,
    url: s.trackViewUrl,
  });
  item.overview = s.collectionName ? `From the album "${s.collectionName}".` : "";
  item.previewUrl = s.previewUrl || "";
  return item;
}

/* --- Podcasts (Apple Podcasts RSS + iTunes Search) --- */
function mapPodcast(pod) {
  return mediaItem({
    id: String(pod.id || ""),
    title: pod.name || "",
    subtitle: pod.artistName || "",
    image: bigArtwork(pod.artworkUrl100),
    year: yearOf(pod.releaseDate),
    tags: (pod.genre || []).slice(0, 3),
    url: pod.url || "",
  });
}

async function podcastList(query) {
  if (query) {
    const data = await requestJson(
      `${ITUNES}/search?term=${encodeURIComponent(query)}&media=podcast&entity=podcast&limit=24`
    );
    return (data.results || [])
      .map((p) =>
        mapPodcast({
          id: p.collectionId,
          name: p.collectionName,
          artistName: p.artistName,
          artworkUrl100: p.artworkUrl100,
          genre: p.genres || [],
          url: p.collectionViewUrl,
        })
      )
      .filter((x) => x.id);
  }
  const data = await requestJson(`${APPLE_RSS}/podcasts/top/25/podcasts.json`);
  const results = (data.feed && data.feed.results) || [];
  return results.map(mapPodcast).filter((x) => x.id);
}

async function podcastDetail(id) {
  const data = await requestJson(
    `${ITUNES}/lookup?id=${encodeURIComponent(id)}&entity=podcastEpisode&limit=25`
  );
  const results = data.results || [];
  const show = results.find((r) => r.kind === "podcast") || results[0];
  if (!show) return null;
  const item = mapPodcast({
    id: show.collectionId,
    name: show.collectionName,
    artistName: show.artistName,
    artworkUrl100: show.artworkUrl600 || show.artworkUrl100,
    genre: show.genres || [],
    url: show.collectionViewUrl,
  });
  item.overview = stripHtml(show.description || "").slice(0, 700);
  item.episodes = results
    .filter(
      (r) => r.kind === "podcast-episode" || r.wrapperType === "podcastEpisode"
    )
    .map((e) => ({
      title: e.trackName || "Episode",
      date: (e.releaseDate || "").slice(0, 10),
      durationMs: e.trackTimeMillis || 0,
      audioUrl: e.previewUrl || e.episodeUrl || "",
      description: stripHtml(e.description || e.shortDescription || "").slice(0, 320),
    }))
    .filter((e) => e.title);
  return item;
}

/* --- Games (FreeToGame) --- */
function mapGame(game) {
  return mediaItem({
    id: String(game.id || ""),
    title: game.title || "",
    subtitle: game.developer || game.publisher || "",
    image: game.thumbnail || "",
    year: yearOf(game.release_date),
    overview: game.short_description || "",
    tags: [game.genre, game.platform].filter(Boolean),
    url: game.game_url || "",
  });
}

async function gameList(query) {
  const data = await requestJson(`${FREETOGAME_BASE}/games?sort-by=popularity`);
  let games = Array.isArray(data) ? data : [];
  if (query) {
    const q = query.toLowerCase();
    games = games.filter((g) => String(g.title || "").toLowerCase().includes(q));
  }
  return games
    .slice(0, 24)
    .map(mapGame)
    .filter((g) => g.id);
}

async function gameDetail(id) {
  const data = await requestJson(
    `${FREETOGAME_BASE}/game?id=${encodeURIComponent(id)}`
  );
  return mapGame(data);
}

/* --- Books (Open Library) --- */
function bookCover(coverId) {
  return coverId ? `${OPENLIBRARY_COVERS}/b/id/${coverId}-L.jpg` : "";
}

function mapBook(doc) {
  const key = String(doc.key || "").replace("/works/", "");
  const firstSentence = Array.isArray(doc.first_sentence)
    ? doc.first_sentence[0]
    : doc.first_sentence;
  return mediaItem({
    id: key,
    title: doc.title || "",
    subtitle: (doc.author_name || []).slice(0, 2).join(", "),
    image: bookCover(doc.cover_i),
    year: doc.first_publish_year ? String(doc.first_publish_year) : "",
    overview: firstSentence || "",
    tags: (doc.subject || []).slice(0, 3),
    url: doc.key ? `${OPENLIBRARY_BASE}${doc.key}` : "",
  });
}

async function bookList(query) {
  if (query) {
    const data = await requestJson(
      `${OPENLIBRARY_BASE}/search.json?q=${encodeURIComponent(query)}&limit=24`
    );
    return (data.docs || []).map(mapBook).filter((b) => b.title);
  }
  const data = await requestJson(`${OPENLIBRARY_BASE}/trending/daily.json?limit=24`);
  return (data.works || [])
    .map((w) =>
      mapBook({
        title: w.title,
        author_name: w.author_name,
        cover_i: w.cover_i,
        first_publish_year: w.first_publish_year,
        key: w.key,
      })
    )
    .filter((b) => b.title);
}

async function bookDetail(id) {
  const data = await requestJson(
    `${OPENLIBRARY_BASE}/works/${encodeURIComponent(id)}.json`
  );
  const description =
    typeof data.description === "string"
      ? data.description
      : (data.description && data.description.value) || "";
  return mediaItem({
    id,
    title: data.title || "",
    image: bookCover((data.covers || [])[0]),
    overview: stripHtml(description),
    tags: (data.subjects || []).slice(0, 4),
    url: `${OPENLIBRARY_BASE}/works/${encodeURIComponent(id)}`,
  });
}

const MEDIA_LISTERS = {
  movie: (q) => cinemetaList("movie", q),
  series: (q) => cinemetaList("series", q),
  music: musicList,
  podcast: podcastList,
  game: gameList,
  book: bookList,
};

const MEDIA_DETAILERS = {
  movie: (id) => cinemetaDetail("movie", id),
  series: (id) => cinemetaDetail("series", id),
  music: musicDetail,
  podcast: podcastDetail,
  game: gameDetail,
  book: bookDetail,
};

// Browse/search one entertainment category. Add ?q= to search.
app.get("/api/media/:category", async (req, res) => {
  const category = String(req.params.category || "").toLowerCase();
  const lister = MEDIA_LISTERS[category];
  if (!lister) return res.status(404).json({ error: "Unknown category" });
  const query = String(req.query.q || "").trim();
  try {
    const results = await lister(query);
    res.json({ category, query, results });
  } catch (err) {
    console.error(`Media list (${category}) failed:`, err.message);
    res
      .status(err.status || 502)
      .json({ error: "Could not load results", detail: err.message });
  }
});

// Details for a single item (adds trailer / preview audio / episodes).
app.get("/api/media/:category/:id", async (req, res) => {
  const category = String(req.params.category || "").toLowerCase();
  const detailer = MEDIA_DETAILERS[category];
  if (!detailer) return res.status(404).json({ error: "Unknown category" });
  const id = String(req.params.id || "").trim();
  if (!id) return res.status(400).json({ error: "Missing id" });
  try {
    const item = await detailer(id);
    if (!item) return res.status(404).json({ error: "Not found" });
    res.json(item);
  } catch (err) {
    console.error(`Media detail (${category}) failed:`, err.message);
    res
      .status(err.status || 502)
      .json({ error: "Could not load item", detail: err.message });
  }
});

// Popular/current headlines by section, or a search query (Google News RSS).
app.get("/api/news", async (req, res) => {
  const section = String(req.query.section || "top").toLowerCase();
  const query = String(req.query.q || "").trim();
  let label;
  let chip;
  let url;
  if (query) {
    label = `Search: ${query}`;
    chip = "Search";
    url = `${GOOGLE_NEWS_BASE}/rss/search?q=${encodeURIComponent(
      query
    )}&${NEWS_PARAMS}`;
  } else {
    label = NEWS_SECTIONS[section];
    if (!label) return res.status(404).json({ error: "Unknown news section" });
    chip = label;
    url = newsFeedUrl(section);
  }
  try {
    const xml = await requestText(url);
    const items = parseNewsItems(xml, label, chip);
    res.json({
      section,
      query,
      label,
      items,
      sections: Object.entries(NEWS_SECTIONS).map(([key, name]) => ({
        key,
        name,
      })),
    });
  } catch (err) {
    console.error(`News (${section}) failed:`, err.message);
    res
      .status(err.status || 502)
      .json({ error: "Could not load news", detail: err.message });
  }
});

// Study material for a field: Wikipedia summary + related books.
async function wikiSummary(topic) {
  const url = `${WIKIPEDIA_API_BASE}/page/summary/${encodeURIComponent(
    topic
  )}?redirect=true`;
  const data = await requestJson(url);
  return {
    title: data.title || topic,
    extract: data.extract || "",
    url:
      (data.content_urls && data.content_urls.desktop
        ? data.content_urls.desktop.page
        : "") ||
      `https://en.wikipedia.org/wiki/${encodeURIComponent(topic)}`,
    image: (data.thumbnail && data.thumbnail.source) || "",
  };
}

async function studyBooks(topic) {
  const url = `${OPENLIBRARY_BASE}/search.json?q=${encodeURIComponent(
    topic
  )}&limit=6&fields=key,title,author_name,first_publish_year,cover_i`;
  const data = await requestJson(url);
  return (data.docs || []).map((doc) => ({
    title: doc.title,
    author: (doc.author_name && doc.author_name[0]) || "Unknown",
    year: doc.first_publish_year || "",
    cover: doc.cover_i
      ? `${OPENLIBRARY_COVERS}/b/id/${doc.cover_i}-M.jpg`
      : "",
    url: doc.key ? `${OPENLIBRARY_BASE}${doc.key}` : "",
  }));
}

app.get("/api/study", async (req, res) => {
  const topic = String(req.query.topic || "").trim();
  if (!topic) return res.status(400).json({ error: "Missing topic" });
  try {
    const [summary, books] = await Promise.all([
      wikiSummary(topic).catch(() => null),
      studyBooks(topic).catch(() => []),
    ]);
    if (!summary && !books.length) {
      return res.status(502).json({ error: "Could not load study material" });
    }
    res.json({ topic, summary, books });
  } catch (err) {
    console.error(`Study (${topic}) failed:`, err.message);
    res
      .status(err.status || 502)
      .json({ error: "Could not load study material", detail: err.message });
  }
});

/* ------------------------------------------------------------------ *
 * Fallbacks
 * ------------------------------------------------------------------ */
// JSON 404 for anything that didn't match a route or a public asset.
app.use((req, res) => {
  res.status(404).json({ error: "Not found" });
});

// Central error handler - never leak stack traces, always answer with JSON.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
    return res.status(400).json({ error: "Invalid JSON body" });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large" });
  }
  console.error("Unhandled error:", err && err.message);
  res.status(500).json({ error: "Internal server error" });
});

/* ------------------------------------------------------------------ *
 * Startup / shutdown
 * ------------------------------------------------------------------ */
let server;

initDb()
  .catch((err) => console.error("Database init failed:", err.message))
  .finally(() => {
    server = app.listen(PORT, () => {
      console.log(`AIVORA backend running at http://localhost:${PORT}`);
    });
  });

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received - shutting down gracefully`);

  const done = () =>
    pool
      .end()
      .then(() => process.exit(0))
      .catch(() => process.exit(0));

  if (server) {
    server.close(done);
    if (typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  } else {
    done();
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

module.exports = app;
