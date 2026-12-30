"use strict";

const modelPicker = document.getElementById("modelPicker");
const themeToggle = document.getElementById("themeToggle");
const workspacesEl = document.getElementById("consoleWorkspaces");

let activeConsoleModel = "general";
let consoleWorkspaces = {};

/* ---------- Backend API client ---------- */
const TOKEN_KEY = "aivora.token";

/* Resolve where the backend lives. When the page is served by the Express
   backend itself (npm start) requests stay same-origin. When the page is
   opened another way (file:// or a separate static dev server) we target the
   local backend instead, and retry once if a same-origin call fails at the
   network level. Override with window.AIVORA_API_BASE if needed. */
const DEFAULT_API_BASE = "http://localhost:3000";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const ON_OTHER_LOCAL_PORT =
  LOCAL_HOSTS.includes(location.hostname) &&
  !!location.port &&
  location.port !== "3000";
let apiBase =
  window.AIVORA_API_BASE ||
  (location.protocol === "file:" || ON_OTHER_LOCAL_PORT ? DEFAULT_API_BASE : "");

function apiUrl(path) {
  return apiBase + path;
}

async function apiFetch(path, options) {
  try {
    return await fetch(apiUrl(path), options);
  } catch (err) {
    if (!apiBase) {
      apiBase = DEFAULT_API_BASE;
      return fetch(apiUrl(path), options);
    }
    throw err;
  }
}

function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}
function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable - ignore */
  }
}

async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  const token = getToken();
  if (auth && token) headers.Authorization = `Bearer ${token}`;

  const res = await apiFetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- Section persistence (activity log + bookmarks) ---------- */
// Best-effort activity logging for signed-in users.
async function logActivity(section, action, { refId, title, meta } = {}) {
  if (!getToken()) return;
  try {
    await api("/api/activity", {
      method: "POST",
      body: { section, action, refId, title, meta },
    });
  } catch {
    /* logging never blocks the UI */
  }
}

const SECTION_LABELS = {
  movie: "Movies",
  series: "Series",
  music: "Music",
  podcast: "Podcasts",
  game: "Games",
  book: "Books",
  news: "News",
  study: "Study",
  quiz: "Quiz",
};

let bookmarkKeys = new Set();
let bookmarksLoaded = false;

function bookmarkKey(section, refId) {
  return `${section}:${refId}`;
}

async function loadBookmarks(force = false) {
  if (!getToken()) {
    bookmarkKeys = new Set();
    bookmarksLoaded = false;
    return bookmarkKeys;
  }
  if (bookmarksLoaded && !force) return bookmarkKeys;
  try {
    const data = await api("/api/bookmarks");
    bookmarkKeys = new Set(
      (data.bookmarks || []).map((b) => bookmarkKey(b.section, b.ref_id))
    );
    bookmarksLoaded = true;
  } catch {
    /* ignore - keep whatever we had */
  }
  return bookmarkKeys;
}

function isBookmarked(section, refId) {
  return bookmarkKeys.has(bookmarkKey(section, refId));
}

// Toggle a bookmark; returns the new saved state.
async function toggleBookmark(entry) {
  const key = bookmarkKey(entry.section, entry.refId);
  if (bookmarkKeys.has(key)) {
    try {
      await api(
        `/api/bookmarks?section=${encodeURIComponent(
          entry.section
        )}&refId=${encodeURIComponent(entry.refId)}`,
        { method: "DELETE" }
      );
      bookmarkKeys.delete(key);
      return false;
    } catch {
      return true;
    }
  }
  try {
    await api("/api/bookmarks", { method: "POST", body: entry });
    bookmarkKeys.add(key);
    logActivity(entry.section, "save", {
      refId: entry.refId,
      title: entry.title,
    });
    return true;
  } catch {
    return false;
  }
}

/* Model chips act as exclusive tabs: opening one closes the others. */
modelPicker.addEventListener("click", (e) => {
  const chip = e.target.closest(".model-chip");
  if (!chip) return;
  activateConsoleTab(chip.dataset.model);
});

/* Helpers */
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function formatBody(text) {
  let html = escapeHtml(text);
  html = html.replace(
    /```(\w*)\n?([\s\S]*?)```/g,
    (_, lang, code) =>
      `<pre><code class="lang-${lang}">${code.replace(/\n$/, "")}</code></pre>`
  );
  return html;
}

function reasonText(err) {
  return err && err.message ? err.message : "Unknown error";
}

function errorText(err) {
  return `<span style="color:#f87171">Error: ${escapeHtml(reasonText(err))}</span>`;
}

function userCard(prompt) {
  const el = document.createElement("article");
  el.className = "card card-user";
  el.innerHTML = `
    <div class="card-top">
      <div class="card-avatar">You</div>
      <span class="card-label">Your prompt</span>
    </div>
    <p class="card-body">${escapeHtml(prompt)}</p>`;
  return el;
}

function aiCard(cfg) {
  const el = document.createElement("article");
  el.className = `card card-ai ${cfg.tag}`;
  el.innerHTML = `
    <div class="card-top">
      <div class="card-avatar">${escapeHtml(cfg.avatar)}</div>
      <span class="card-model">${escapeHtml(cfg.name)}</span>
    </div>
    <div class="card-body">
      <span class="typing"><span></span><span></span><span></span></span>
    </div>`;
  return el;
}

/* Each section is independent: it keeps its own prompt, output and data.
   The order here also drives the tab bar. */
const MODEL_ORDER = ["general", "creative", "analyst", "coder"];

/* Compose the prompt for one section, folding in that section's own
   Creative format / interests and Analyst data context. */
function buildSectionPrompt(cfg, prompt, ws) {
  let sys = cfg.system;
  let context = "";
  if (cfg.id === "creative" && ws && ws.creative) {
    sys += ` ${ws.creative.promptPrefix()}`;
  }
  if (cfg.id === "coder" && ws && ws.coder) {
    sys += ` ${ws.coder.promptPrefix()}`;
    const code = ws.coder.codeValue();
    if (code) {
      context += `\n\nCode from the user:\n\`\`\`${ws.coder.fence()}\n${code}\n\`\`\``;
    }
  }
  if (cfg.id === "analyst" && ws && ws.analyst && ws.analyst.getSummary()) {
    context = `\n\nData context: ${ws.analyst.getSummary()}`;
  }
  return `${sys}${context}\n\nUser: ${prompt}`;
}

/* Model metadata + system framing, shared by every dedicated model page.
   Each card on the Models page links to the same interface, configured here. */
const MODELS = {
  general: {
    name: "General",
    tag: "general",
    avatar: "G",
    accent: "#6d8bff",
    desc: "Balanced, helpful answers for everyday questions.",
    system:
      "You are the General model. Give a clear, balanced and helpful answer. " +
      "Be concise and accurate.",
  },
  creative: {
    name: "Creative",
    tag: "creative",
    avatar: "C",
    accent: "#ec4899",
    desc: "Stories, ideas and imaginative writing.",
    system:
      "You are the Creative model. Respond with imagination, vivid language " +
      "and original ideas.",
  },
  analyst: {
    name: "Analyst",
    tag: "analyst",
    avatar: "A",
    accent: "#22d3ee",
    desc: "Structured analysis and clear reasoning.",
    system:
      "You are the Analyst model. Answer with a short structured analysis " +
      "using clear reasoning and brief bullet points.",
  },
  coder: {
    name: "Coder",
    tag: "coder",
    avatar: "{}",
    accent: "#34d399",
    desc: "Code, debugging and technical answers.",
    system:
      "You are the Coder model. Give precise technical answers with clean, " +
      "working code examples and short explanations.",
  },
};

/* Creative mode formats and the clickable interests shown for each. */
const CREATIVE_TYPES = {
  story: {
    label: "Story",
    placeholder: "e.g. A lighthouse keeper who befriends a storm",
    interests: ["Sci-fi", "Fantasy", "Mystery", "Adventure", "Romance", "Horror"],
  },
  blog: {
    label: "Blog",
    placeholder: "e.g. Why remote work is here to stay",
    interests: ["Technology", "Productivity", "Travel", "Health", "Finance", "Career"],
  },
  email: {
    label: "Email",
    placeholder: "e.g. Follow-up after a job interview",
    interests: ["Follow-up", "Cold outreach", "Apology", "Thank you", "Introduction", "Promotion"],
  },
  caption: {
    label: "Caption",
    placeholder: "e.g. Sunrise hike with friends",
    interests: ["Instagram", "LinkedIn", "Twitter/X", "TikTok", "Motivational", "Funny"],
  },
};

/* Programming languages for the Coder section. `fence` is the markdown code
   fence tag the model should use; `placeholder` hints at the kind of request. */
const CODER_LANGUAGES = {
  auto: { label: "Auto-detect", fence: "", placeholder: "Describe what you want to build and I'll pick the best language" },
  javascript: { label: "JavaScript", fence: "js", placeholder: "e.g. a function that debounces another function" },
  typescript: { label: "TypeScript", fence: "ts", placeholder: "e.g. a typed utility to group an array by key" },
  python: { label: "Python", fence: "python", placeholder: "e.g. read a CSV and plot the totals" },
  java: { label: "Java", fence: "java", placeholder: "e.g. a thread-safe singleton class" },
  c: { label: "C", fence: "c", placeholder: "e.g. a function that reverses a linked list" },
  cpp: { label: "C++", fence: "cpp", placeholder: "e.g. a template function to find the max" },
  csharp: { label: "C#", fence: "csharp", placeholder: "e.g. an async method that retries on failure" },
  go: { label: "Go", fence: "go", placeholder: "e.g. a worker pool with goroutines" },
  rust: { label: "Rust", fence: "rust", placeholder: "e.g. parse a config file with error handling" },
  php: { label: "PHP", fence: "php", placeholder: "e.g. validate and sanitize form input" },
  ruby: { label: "Ruby", fence: "ruby", placeholder: "e.g. a class that wraps an API client" },
  swift: { label: "Swift", fence: "swift", placeholder: "e.g. a SwiftUI view with a list" },
  kotlin: { label: "Kotlin", fence: "kotlin", placeholder: "e.g. a coroutine that fetches data" },
  sql: { label: "SQL", fence: "sql", placeholder: "e.g. find the top 5 customers by revenue" },
  html: { label: "HTML", fence: "html", placeholder: "e.g. a responsive card layout" },
  css: { label: "CSS", fence: "css", placeholder: "e.g. a smooth hover animation" },
  bash: { label: "Bash / Shell", fence: "bash", placeholder: "e.g. a script that backs up a folder" },
  r: { label: "R", fence: "r", placeholder: "e.g. summarize a data frame by group" },
  matlab: { label: "MATLAB", fence: "matlab", placeholder: "e.g. solve a system of equations" },
  dart: { label: "Dart", fence: "dart", placeholder: "e.g. a Flutter widget with state" },
  scala: { label: "Scala", fence: "scala", placeholder: "e.g. transform a list with a functional pipeline" },
  perl: { label: "Perl", fence: "perl", placeholder: "e.g. a regex script to parse logs" },
  lua: { label: "Lua", fence: "lua", placeholder: "e.g. a table-based module" },
  haskell: { label: "Haskell", fence: "haskell", placeholder: "e.g. a pure function over a list" },
  elixir: { label: "Elixir", fence: "elixir", placeholder: "e.g. a GenServer for state" },
  objectivec: { label: "Objective-C", fence: "objectivec", placeholder: "e.g. a category method for NSString" },
};

/* What the Coder should do; combinable, like the creative interest chips. */
const CODER_TASKS = [
  { label: "Write code", instruction: "Write new, complete code for this request." },
  { label: "Explain", instruction: "Explain what the code does, step by step." },
  { label: "Debug", instruction: "Find and explain the bugs in the code." },
  { label: "Fix", instruction: "Fix the problems and show the corrected code." },
  { label: "Optimize", instruction: "Refactor for performance, clarity and best practices." },
  { label: "Add tests", instruction: "Add meaningful unit tests for the code." },
  { label: "Convert", instruction: "Convert the code into the selected language." },
];

/* Send one prompt to the Express backend (POST /api/chat).
   Pass a provider name to target a specific AI backend. */
async function askGroq(prompt, provider) {
  const res = await apiFetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(provider ? { prompt, provider } : { prompt }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }

  const reply = (data.reply || "").trim();
  if (!reply) throw new Error("Empty response from server");
  return {
    reply,
    provider: data.provider || "groq",
    model: data.model || "",
  };
}

/* Run one box and time it. Never throws - failures become { ok: false }. */
async function runBox(promptText, provider) {
  const started = performance.now();
  try {
    const r = await askGroq(promptText, provider);
    return {
      ok: true,
      reply: r.reply,
      provider: r.provider,
      model: r.model,
      latencyMs: Math.round(performance.now() - started),
    };
  } catch (err) {
    return {
      ok: false,
      error: reasonText(err),
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

/* ---------- Console sections (one independent workspace per model) ----------
   Each tab owns its own prompt, response log, extras and stored data. Opening
   a tab hides the others; a running request keeps going and writes into its
   own section even while another tab is shown. */

const SECTION_KEY = "aivora.sections";

const SECTION_PLACEHOLDERS = {
  general: "Ask anything - three AIs will answer... e.g. Recommend a movie for tonight",
  analyst: "Ask about your data (analyze a file first)...",
  coder: "Describe what you want to build or debug...",
};

/* The General section sends the same prompt to three AI providers, then builds
   a Comparison answer and picks the Best answer from the three. */
const GENERAL_AI = [
  { key: "groq", name: "AI response 1", tag: "general", avatar: "1" },
  { key: "openrouter", name: "AI response 2", tag: "creative", avatar: "2" },
  { key: "cerebras", name: "AI response 3", tag: "analyst", avatar: "3" },
];

const GENERAL_SUMMARY_DEFS = [
  { name: "Comparison Answer", tag: "comparison", avatar: "VS" },
  { name: "Best Answer", tag: "best", avatar: "\u2605" },
];

const CREATIVE_EXTRAS_HTML = `
  <div class="model-extras console-extras">
    <div class="creative-bar">
      <span class="creative-label">Creative format</span>
      <div class="select-wrap">
        <select class="creative-select" aria-label="Creative format">
          <option value="story">Story</option>
          <option value="blog">Blog</option>
          <option value="email">Email</option>
          <option value="caption">Caption</option>
        </select>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </div>
    </div>
    <p class="creative-hint">Pick your interests to shape the result:</p>
    <div class="creative-chips" role="group" aria-label="Pick your interests"></div>
  </div>`;

const ANALYST_EXTRAS_HTML = `
  <div class="model-extras console-extras analyst-extras">
    <div class="analyst-tabs" role="tablist" aria-label="Data source">
      <button class="analyst-tab is-active" type="button" role="tab" aria-selected="true" data-src="text">Paste text</button>
      <button class="analyst-tab" type="button" role="tab" aria-selected="false" data-src="file">Upload CSV</button>
    </div>
    <div class="analyst-pane" data-pane="text">
      <textarea class="analyst-text" placeholder="Paste text or CSV data here...&#10;e.g.&#10;region,sales,month&#10;West,1200,Jan&#10;East,900,Jan"></textarea>
    </div>
    <div class="analyst-pane" data-pane="file" hidden>
      <label class="drop-zone">
        <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
        <span class="drop-title">Drop a CSV or text file here</span>
        <span class="drop-sub">or click to browse &middot; CSV / TXT &middot; max 1 MB</span>
        <input class="analyst-file" type="file" accept=".csv,.txt,text/csv,text/plain" hidden />
      </label>
      <p class="file-info analyst-file-info" hidden></p>
    </div>
    <button class="send-btn analyst-run" type="button">
      <span class="send-label">Analyze data</span>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg>
    </button>
    <p class="form-msg analyst-msg" role="status"></p>
    <section class="analyst-output" hidden aria-live="polite"></section>
  </div>`;

const CODER_EXTRAS_HTML = `
  <div class="model-extras console-extras coder-extras">
    <div class="creative-bar">
      <span class="creative-label">Language</span>
      <div class="select-wrap">
        <select class="coder-select" aria-label="Programming language">
          <option value="auto">Auto-detect</option>
          <option value="javascript">JavaScript</option>
          <option value="typescript">TypeScript</option>
          <option value="python">Python</option>
          <option value="java">Java</option>
          <option value="c">C</option>
          <option value="cpp">C++</option>
          <option value="csharp">C#</option>
          <option value="go">Go</option>
          <option value="rust">Rust</option>
          <option value="php">PHP</option>
          <option value="ruby">Ruby</option>
          <option value="swift">Swift</option>
          <option value="kotlin">Kotlin</option>
          <option value="sql">SQL</option>
          <option value="html">HTML</option>
          <option value="css">CSS</option>
          <option value="bash">Bash / Shell</option>
          <option value="r">R</option>
          <option value="matlab">MATLAB</option>
          <option value="dart">Dart</option>
          <option value="scala">Scala</option>
          <option value="perl">Perl</option>
          <option value="lua">Lua</option>
          <option value="haskell">Haskell</option>
          <option value="elixir">Elixir</option>
          <option value="objectivec">Objective-C</option>
        </select>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </div>
    </div>
    <p class="creative-hint">What should the Coder do?</p>
    <div class="coder-tasks" role="group" aria-label="Coding tasks"></div>

    <div class="coder-editor">
      <div class="coder-editor-head">
        <span class="coder-editor-title">Code editor</span>
        <button type="button" class="run-btn coder-run" aria-label="Run code">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
          <span class="run-label">Run</span>
        </button>
      </div>
      <textarea class="coder-code" rows="6" spellcheck="false" placeholder="Write your code here, then press Run..."></textarea>
      <div class="coder-runbar"><span class="coder-run-msg" role="status"></span></div>
    </div>

    <div class="coder-output" hidden aria-live="polite">
      <div class="coder-output-head">
        <h3>Output</h3>
        <button type="button" class="ghost-btn coder-output-clear">Clear</button>
      </div>
      <pre class="coder-output-pre"></pre>
    </div>
  </div>`;

function loadSectionDraft(id) {
  const all = readStore(SECTION_KEY, {}) || {};
  return all[id] || "";
}
function saveSectionDraft(id, value) {
  const all = readStore(SECTION_KEY, {}) || {};
  all[id] = value;
  writeStore(SECTION_KEY, all);
}

function growTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 180) + "px";
}

function buildConsoleWorkspace(cfg) {
  const root = document.createElement("section");
  root.className = "workspace";
  root.dataset.workspace = cfg.id;
  root.hidden = true;

  const extras =
    cfg.id === "creative"
      ? CREATIVE_EXTRAS_HTML
      : cfg.id === "analyst"
      ? ANALYST_EXTRAS_HTML
      : cfg.id === "coder"
      ? CODER_EXTRAS_HTML
      : "";

  root.innerHTML = `
    ${extras}
    <form class="prompt-box workspace-form" autocomplete="off">
      <label class="sr-only">Enter your prompt</label>
      <textarea class="workspace-input" rows="1"></textarea>
      <button type="submit" class="send-btn workspace-send">
        <span class="send-label">Send</span>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg>
      </button>
    </form>
    <p class="hint">Press <kbd>Enter</kbd> to send &middot; <kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line</p>
    <section class="results workspace-results" aria-live="polite">
      <div class="results-head workspace-results-head" hidden>
        <h2>Responses</h2>
        <button class="ghost-btn workspace-clear" type="button">Clear</button>
      </div>
      <div class="responses workspace-responses"></div>
    </section>`;

  const ws = {
    id: cfg.id,
    cfg,
    root,
    input: root.querySelector(".workspace-input"),
    form: root.querySelector(".workspace-form"),
    sendBtn: root.querySelector(".workspace-send"),
    resultsHead: root.querySelector(".workspace-results-head"),
    responses: root.querySelector(".workspace-responses"),
    clearBtn: root.querySelector(".workspace-clear"),
    creative: null,
    analyst: null,
    coder: null,
  };

  ws.input.placeholder = SECTION_PLACEHOLDERS[cfg.id] || `Ask the ${cfg.name} model...`;

  if (cfg.id === "creative") {
    ws.creative = createCreativeController(root);
    if (ws.creative) {
      ws.creative.reset();
      ws.input.placeholder = ws.creative.placeholderFor();
    }
  }
  if (cfg.id === "analyst") {
    ws.analyst = createAnalystController(root, () => {
      ws.input.placeholder = "Ask a question about this data...";
    });
  }
  if (cfg.id === "coder") {
    ws.coder = createCoderController(root, () => {
      ws.input.placeholder = ws.coder.placeholderFor();
    });
    if (ws.coder) {
      ws.coder.reset();
      ws.input.placeholder = ws.coder.placeholderFor();
    }
  }

  ws.input.addEventListener("input", () => {
    growTextarea(ws.input);
    saveSectionDraft(ws.id, ws.input.value);
  });
  ws.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      ws.form.requestSubmit();
    }
  });
  ws.form.addEventListener("submit", (e) => {
    e.preventDefault();
    sendSection(ws);
  });
  ws.clearBtn.addEventListener("click", () => {
    ws.responses.innerHTML = "";
    ws.resultsHead.hidden = true;
  });

  const draft = loadSectionDraft(ws.id);
  if (draft) {
    ws.input.value = draft;
    growTextarea(ws.input);
  }

  return ws;
}

async function sendGeneralMulti(ws) {
  const prompt = ws.input.value.trim();
  if (!prompt) return;

  ws.resultsHead.hidden = false;
  ws.responses.prepend(userCard(prompt));
  ws.input.value = "";
  saveSectionDraft(ws.id, "");
  growTextarea(ws.input);
  ws.sendBtn.disabled = true;

  const ais = GENERAL_AI.map((cfg) => ({ ...cfg }));
  const cards = [...ais, ...GENERAL_SUMMARY_DEFS].map((cfg) => {
    const el = aiCard(cfg);
    ws.responses.append(el);
    return el;
  });
  const bodies = cards.map((c) => c.querySelector(".card-body"));
  const records = [];

  // Phase 1: the same prompt to three providers, requested in parallel.
  const modelResults = await Promise.all(
    ais.map((cfg) => runBox(`${prompt}`, cfg.key))
  );
  const answers = modelResults.map((r, i) => {
    if (r.ok) {
      bodies[i].innerHTML = formatBody(r.reply);
      records.push({
        box: ais[i].name,
        provider: r.provider,
        model: r.model,
        text: r.reply,
        status: "ok",
        latencyMs: r.latencyMs,
      });
      return `${ais[i].name} (${r.provider}):\n${r.reply}`;
    }
    bodies[i].innerHTML = errorText({ message: r.error });
    records.push({
      box: ais[i].name,
      status: "error",
      error: r.error,
      latencyMs: r.latencyMs,
    });
    return `${ais[i].name}: (no answer - ${r.error})`;
  });

  // Phase 2: comparison + best, built from the answers, in parallel.
  const joined = answers.join("\n\n");
  const summaryPrompts = [
    `Compare the following AI answers to the question "${prompt}". ` +
      `Highlight similarities and differences, then state which answer is ` +
      `strongest and why.\n\n${joined}`,
    `Using the following AI answers to the question "${prompt}", write ` +
      `the single best, final answer out of the three. Be decisive and ` +
      `concise.\n\n${joined}`,
  ];
  const offset = ais.length;
  const summaryResults = await Promise.all(
    GENERAL_SUMMARY_DEFS.map((cfg, i) => runBox(summaryPrompts[i]))
  );
  summaryResults.forEach((r, i) => {
    const idx = offset + i;
    if (r.ok) {
      bodies[idx].innerHTML = formatBody(r.reply);
      records.push({
        box: GENERAL_SUMMARY_DEFS[i].name,
        provider: r.provider,
        model: r.model,
        text: r.reply,
        status: "ok",
        latencyMs: r.latencyMs,
      });
    } else {
      bodies[idx].innerHTML = errorText({ message: r.error });
      records.push({
        box: GENERAL_SUMMARY_DEFS[i].name,
        status: "error",
        error: r.error,
        latencyMs: r.latencyMs,
      });
    }
  });

  ws.sendBtn.disabled = false;
  ws.input.focus();
  saveChat(prompt, records);
}

async function sendSection(ws) {
  if (ws.id === "general") return sendGeneralMulti(ws);

  const prompt = ws.input.value.trim();
  if (!prompt) return;

  ws.resultsHead.hidden = false;
  ws.responses.prepend(userCard(prompt));
  ws.input.value = "";
  saveSectionDraft(ws.id, "");
  growTextarea(ws.input);
  ws.sendBtn.disabled = true;

  const card = aiCard(ws.cfg);
  ws.responses.append(card);
  const body = card.querySelector(".card-body");

  const r = await runBox(buildSectionPrompt(ws.cfg, prompt, ws));
  const records = [];
  if (r.ok) {
    body.innerHTML = formatBody(r.reply);
    records.push({
      box: ws.cfg.name,
      provider: r.provider,
      model: r.model,
      text: r.reply,
      status: "ok",
      latencyMs: r.latencyMs,
    });
  } else {
    body.innerHTML = errorText({ message: r.error });
    records.push({
      box: ws.cfg.name,
      status: "error",
      error: r.error,
      latencyMs: r.latencyMs,
    });
  }
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  ws.sendBtn.disabled = false;
  ws.input.focus();

  saveChat(prompt, records);
}

function activateConsoleTab(id, { focus = true } = {}) {
  if (!consoleWorkspaces[id]) return;
  activeConsoleModel = id;
  modelPicker.querySelectorAll(".model-chip").forEach((chip) => {
    const active = chip.dataset.model === id;
    chip.classList.toggle("is-active", active);
    chip.setAttribute("aria-selected", String(active));
  });
  Object.values(consoleWorkspaces).forEach((ws) => {
    ws.root.hidden = ws.id !== id;
  });
  const ws = consoleWorkspaces[id];
  if (focus && ws && ws.input) ws.input.focus();
}

function buildConsoleWorkspaces() {
  if (!workspacesEl) return;
  MODEL_ORDER.forEach((id) => {
    const ws = buildConsoleWorkspace({ id, ...MODELS[id] });
    consoleWorkspaces[id] = ws;
    workspacesEl.appendChild(ws.root);
  });
  activateConsoleTab(activeConsoleModel, { focus: false });
}

function clearAllWorkspaces() {
  Object.values(consoleWorkspaces).forEach((ws) => {
    ws.responses.innerHTML = "";
    ws.resultsHead.hidden = true;
  });
}

/* Theme toggle */
themeToggle.addEventListener("click", () => {
  applyTheme(currentTheme() === "light" ? "dark" : "light");
});

/* ---------- Profile / auth / history ---------- */
const PROFILE_KEY = "aivora.user";
const HISTORY_KEY = "aivora.history";
const HISTORY_PREF_KEY = "aivora.saveHistory";

const profileBtn = document.getElementById("profileBtn");
const profilePanel = document.getElementById("profilePanel");
const profileOverlay = document.getElementById("profileOverlay");
const profileClose = document.getElementById("profileClose");

function readStore(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable - ignore */
  }
}

let profileUser = readStore(PROFILE_KEY, null); // cached; server is source of truth
let chatHistory = readStore(HISTORY_KEY, []); // guest-only local history
let serverHistory = []; // signed-in history from the server
let saveHistory = readStore(HISTORY_PREF_KEY, true);

function showView(viewId) {
  tabs.forEach((t) => {
    const active = t.dataset.view === viewId;
    t.classList.toggle("is-active", active);
    t.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".profile-view").forEach((v) => {
    v.hidden = v.id !== viewId;
  });
  if (viewId === "view-saved") renderSaved();
}

function openProfile(viewId) {
  profileOverlay.hidden = false;
  profilePanel.setAttribute("aria-hidden", "false");
  profileBtn.setAttribute("aria-expanded", "true");
  requestAnimationFrame(() => {
    profileOverlay.classList.add("is-open");
    profilePanel.classList.add("is-open");
  });
  document.body.style.overflow = "hidden";
  if (viewId) showView(viewId);
  profileClose.focus();
}
function closeProfile() {
  profileOverlay.classList.remove("is-open");
  profilePanel.classList.remove("is-open");
  profilePanel.setAttribute("aria-hidden", "true");
  profileBtn.setAttribute("aria-expanded", "false");
  document.body.style.overflow = "";
  setTimeout(() => {
    profileOverlay.hidden = true;
  }, 280);
  profileBtn.focus();
}

const tabs = Array.from(document.querySelectorAll(".profile-tab"));
tabs.forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));

profileBtn.addEventListener("click", () => openProfile());
profileClose.addEventListener("click", closeProfile);
profileOverlay.addEventListener("click", closeProfile);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && profilePanel.classList.contains("is-open")) {
    closeProfile();
  }
});

function initials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "G";
  return (parts[0][0] + (parts[1] ? parts[1][0] : "")).toUpperCase();
}
function setMsg(el, text, ok) {
  el.textContent = text;
  el.classList.toggle("ok", !!ok);
  el.classList.toggle("err", !ok && !!text);
}
function renderProfile() {
  const signedIn = !!profileUser && !!getToken();
  const name = signedIn ? profileUser.name : "Guest";
  const email = signedIn ? profileUser.email : "-";

  document.getElementById("profileName").textContent = name;
  document.getElementById("profileSub").textContent = signedIn
    ? email
    : "Not signed in";
  document.getElementById("profileAvatar").textContent = initials(
    signedIn ? profileUser.name : ""
  );
  document.getElementById("pName").textContent = name;
  document.getElementById("pEmail").textContent = email;
  document.getElementById("pStatus").textContent = signedIn
    ? "Signed in"
    : "Not signed in";
  document.getElementById("logoutBtn").hidden = !signedIn;
}

function historyItems() {
  if (getToken()) {
    return serverHistory.map((c) => ({
      prompt: c.user_prompt,
      at: new Date(c.created_at).getTime(),
      count: Array.isArray(c.responses) ? c.responses.length : 0,
    }));
  }
  return chatHistory.map((c) => ({ prompt: c.prompt, at: c.at }));
}

function renderHistory() {
  const list = document.getElementById("historyList");
  const empty = document.getElementById("historyEmpty");
  const items = historyItems();
  list.innerHTML = "";
  if (!items.length) {
    empty.hidden = false;
    empty.textContent = getToken()
      ? "No history yet. Ask something to see it here."
      : "Sign in to save your chat history to the database.";
    return;
  }
  empty.hidden = true;
  items.slice(0, 50).forEach((item) => {
    const li = document.createElement("li");
    li.className = "history-item";
    li.textContent = item.prompt;
    const time = document.createElement("time");
    time.textContent = new Date(item.at).toLocaleString();
    li.appendChild(time);
    list.appendChild(li);
  });
}

async function renderSaved() {
  const list = document.getElementById("savedList");
  const empty = document.getElementById("savedEmpty");
  if (!list || !empty) return;
  list.innerHTML = "";
  if (!getToken()) {
    empty.hidden = false;
    empty.textContent = "Sign in to save and sync bookmarks across your devices.";
    return;
  }
  empty.hidden = false;
  empty.textContent = "Loading saved items\u2026";
  let items = [];
  try {
    const data = await api("/api/bookmarks");
    items = data.bookmarks || [];
  } catch {
    empty.textContent = "Could not load your saved items right now.";
    return;
  }
  if (!items.length) {
    empty.hidden = false;
    empty.textContent =
      "Nothing saved yet. Tap \u2606 on any movie, song, article or book to save it here.";
    return;
  }
  empty.hidden = true;
  items.forEach((b) => {
    const li = document.createElement("li");
    li.className = "saved-item";
    if (b.image) {
      const img = document.createElement("img");
      img.className = "saved-thumb";
      img.src = b.image;
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      li.appendChild(img);
    }
    const body = document.createElement("div");
    body.className = "saved-body";
    const label = SECTION_LABELS[b.section] || b.section;
    if (b.url) {
      const title = document.createElement("a");
      title.className = "saved-title";
      title.href = b.url;
      title.target = "_blank";
      title.rel = "noopener noreferrer";
      title.textContent = b.title || "Untitled";
      body.appendChild(title);
    } else {
      const title = document.createElement("span");
      title.className = "saved-title";
      title.textContent = b.title || "Untitled";
      body.appendChild(title);
    }
    const meta = document.createElement("span");
    meta.className = "saved-meta";
    meta.textContent = [label, b.subtitle].filter(Boolean).join(" \u00B7 ");
    body.appendChild(meta);
    li.appendChild(body);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost-btn saved-remove";
    remove.textContent = "\u2605";
    remove.title = "Remove bookmark";
    remove.setAttribute("aria-label", "Remove bookmark");
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try {
        await api(
          `/api/bookmarks?section=${encodeURIComponent(
            b.section
          )}&refId=${encodeURIComponent(b.ref_id)}`,
          { method: "DELETE" }
        );
        bookmarkKeys.delete(bookmarkKey(b.section, b.ref_id));
        renderSaved();
      } catch {
        remove.disabled = false;
      }
    });
    li.appendChild(remove);
    list.appendChild(li);
  });
}

/* Persist a completed chat: to the database when signed in, else locally. */
async function saveChat(prompt, records) {
  if (!saveHistory) return;
  if (getToken()) {
    try {
      await api("/api/chats", { method: "POST", body: { prompt, responses: records } });
      await loadHistory();
    } catch (err) {
      console.error("Failed to save chat to database:", err.message);
    }
  } else {
    chatHistory.unshift({ prompt, at: Date.now() });
    chatHistory = chatHistory.slice(0, 100);
    writeStore(HISTORY_KEY, chatHistory);
    renderHistory();
  }
}

async function loadHistory() {
  if (getToken()) {
    try {
      const data = await api("/api/chats");
      serverHistory = data.chats || [];
    } catch {
      serverHistory = [];
    }
  } else {
    serverHistory = [];
  }
  renderHistory();
}

document.getElementById("signupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("signupName").value.trim();
  const email = document.getElementById("signupEmail").value.trim();
  const pass = document.getElementById("signupPassword").value;
  const msg = document.getElementById("signupMsg");

  if (!name || !email || pass.length < 6) {
    setMsg(msg, "Please fill all fields (password 6+ characters).", false);
    return;
  }
  try {
    const data = await api("/api/auth/signup", {
      method: "POST",
      auth: false,
      body: { name, email, password: pass },
    });
    setToken(data.token);
    profileUser = data.user;
    writeStore(PROFILE_KEY, profileUser);
    renderProfile();
    e.target.reset();
    setMsg(msg, "Account created!", true);
    await loadHistory();
    await loadBookmarks(true);
    showView("view-profile");
  } catch (err) {
    setMsg(msg, err.message, false);
  }
});

document.getElementById("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("loginEmail").value.trim();
  const pass = document.getElementById("loginPassword").value;
  const msg = document.getElementById("loginMsg");

  if (!email || !pass) {
    setMsg(msg, "Enter your email and password.", false);
    return;
  }
  try {
    const data = await api("/api/auth/login", {
      method: "POST",
      auth: false,
      body: { email, password: pass },
    });
    setToken(data.token);
    profileUser = data.user;
    writeStore(PROFILE_KEY, profileUser);
    renderProfile();
    e.target.reset();
    setMsg(msg, "Signed in.", true);
    await loadHistory();
    await loadBookmarks(true);
    showView("view-profile");
  } catch (err) {
    setMsg(msg, err.message, false);
  }
});

document.getElementById("logoutBtn").addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    /* ignore - clear locally anyway */
  }
  setToken("");
  profileUser = null;
  serverHistory = [];
  bookmarkKeys = new Set();
  bookmarksLoaded = false;
  writeStore(PROFILE_KEY, null);
  renderProfile();
  renderHistory();
  renderSaved();
});

document.getElementById("clearHistoryBtn").addEventListener("click", async () => {
  if (getToken()) {
    try {
      await api("/api/chats", { method: "DELETE" });
    } catch {
      /* ignore */
    }
    serverHistory = [];
  }
  chatHistory = [];
  writeStore(HISTORY_KEY, []);
  clearAllWorkspaces();
  renderHistory();
});

async function clearAllData() {
  if (getToken()) {
    try {
      await api("/api/account", { method: "DELETE" });
    } catch {
      /* ignore */
    }
    setToken("");
  }
  profileUser = null;
  chatHistory = [];
  serverHistory = [];
  bookmarkKeys = new Set();
  bookmarksLoaded = false;
  writeStore(PROFILE_KEY, null);
  writeStore(HISTORY_KEY, []);
  clearAllWorkspaces();
  renderProfile();
  renderHistory();
  renderSaved();
  showView("view-profile");
}

document.getElementById("clearDataBtn").addEventListener("click", clearAllData);

const saveToggle = document.getElementById("saveHistoryToggle");
const settingSaveHistory = document.getElementById("settingSaveHistory");
function syncHistoryToggles() {
  saveToggle.checked = saveHistory;
  if (settingSaveHistory) settingSaveHistory.checked = saveHistory;
}
syncHistoryToggles();
saveToggle.addEventListener("change", () => {
  saveHistory = saveToggle.checked;
  writeStore(HISTORY_PREF_KEY, saveHistory);
  syncHistoryToggles();
});
if (settingSaveHistory) {
  settingSaveHistory.addEventListener("change", () => {
    saveHistory = settingSaveHistory.checked;
    writeStore(HISTORY_PREF_KEY, saveHistory);
    syncHistoryToggles();
  });
}

/* ---------- Theme (shared by header toggle + Settings) ---------- */
const THEME_KEY = "aivora.theme";
const themeSegBtns = Array.from(document.querySelectorAll("#themeSeg .seg-btn"));

function currentTheme() {
  return document.documentElement.getAttribute("data-theme") === "light"
    ? "light"
    : "dark";
}
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  writeStore(THEME_KEY, theme);
  themeSegBtns.forEach((b) =>
    b.classList.toggle("is-active", b.dataset.themeValue === theme)
  );
}
themeSegBtns.forEach((b) =>
  b.addEventListener("click", () => applyTheme(b.dataset.themeValue))
);
const savedTheme = readStore(THEME_KEY, null);
if (savedTheme) document.documentElement.setAttribute("data-theme", savedTheme);
applyTheme(currentTheme());

/* ---------- Page router (single navbar -> different pages) ---------- */
const navLinks = Array.from(document.querySelectorAll(".nav-link"));
const pages = Array.from(document.querySelectorAll(".page"));

function setNavActive(name) {
  navLinks.forEach((b) => {
    const isActive = b.dataset.page === name;
    b.classList.toggle("is-active", isActive);
    if (isActive) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
}

function showPage(name, updateHash = true) {
  const target = pages.some((p) => p.dataset.page === name) ? name : "console";
  pages.forEach((p) => {
    p.hidden = p.dataset.page !== target;
  });
  if (target === "entertainment") closeEntDetail();
  if (target === "news" && !newsLoaded) {
    newsLoaded = true;
    loadNews(NEWS_DEFAULT);
  }
  if (target === "study") initStudy();
  if (target === "quiz") {
    initQuiz();
    showQuizModules(false);
  }
  setNavActive(target);
  if (updateHash) history.replaceState(null, "", `#${target}`);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

navLinks.forEach((b) =>
  b.addEventListener("click", () => showPage(b.dataset.page))
);

/* ---------- Model detail page (shared interface for every model) ---------- */
const pageModel = document.getElementById("page-model");
const modelBack = document.getElementById("modelBack");
const modelIcon = document.getElementById("modelIcon");
const modelKicker = document.getElementById("modelKicker");
const modelTitle = document.getElementById("modelTitle");
const modelDesc = document.getElementById("modelDesc");
const modelForm = document.getElementById("modelForm");
const modelInput = document.getElementById("modelInput");
const modelSend = document.getElementById("modelSend");
const modelResponses = document.getElementById("modelResponses");
const modelResultsHead = document.getElementById("modelResultsHead");
const modelClearBtn = document.getElementById("modelClearBtn");
const modelExtras = document.getElementById("modelExtras");
const analystExtras = document.getElementById("analystExtras");
const coderExtras = document.getElementById("coderExtras");

let currentModelId = "general";

/* ---------- Creative controller (format dropdown + interest chips) ---------- */
function createCreativeController(root) {
  if (!root) return null;
  const select = root.querySelector(".creative-select");
  const chips = root.querySelector(".creative-chips");
  if (!select || !chips) return null;
  let interests = [];

  function render() {
    const cfg = CREATIVE_TYPES[select.value] || CREATIVE_TYPES.story;
    interests = [];
    chips.innerHTML = "";
    cfg.interests.forEach((label) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "model-chip";
      chip.textContent = label;
      chip.addEventListener("click", () => {
        const active = chip.classList.toggle("is-active");
        interests = active
          ? interests.concat(label)
          : interests.filter((i) => i !== label);
      });
      chips.appendChild(chip);
    });
    return cfg;
  }

  select.addEventListener("change", render);

  return {
    render,
    reset() {
      select.value = "story";
      return render();
    },
    placeholderFor() {
      return (CREATIVE_TYPES[select.value] || CREATIVE_TYPES.story).placeholder;
    },
    promptPrefix() {
      const cfg = CREATIVE_TYPES[select.value] || CREATIVE_TYPES.story;
      const extra = interests.length
        ? ` Center it on these interests: ${interests.join(", ")}.`
        : "";
      return `Produce a ${cfg.label.toLowerCase()}.${extra}`;
    },
  };
}

/* ---------- Analyst controller (text / CSV upload + structure + charts) ---------- */
function createAnalystController(root, onAnalyzed) {
  if (!root) return null;
  const tabs = Array.from(root.querySelectorAll(".analyst-tab"));
  const panes = Array.from(root.querySelectorAll(".analyst-pane"));
  const textEl = root.querySelector(".analyst-text");
  const fileEl = root.querySelector(".analyst-file");
  const fileInfo = root.querySelector(".analyst-file-info");
  const dropZone = root.querySelector(".drop-zone");
  const runBtn = root.querySelector(".analyst-run");
  const msgEl = root.querySelector(".analyst-msg");
  const results = root.querySelector(".analyst-output");
  if (!runBtn || !textEl) return null;

  let state = { filename: "", fileContent: "", lastSummary: "" };

  function setTab(src) {
    tabs.forEach((t) => {
      const active = t.dataset.src === src;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", String(active));
    });
    panes.forEach((p) => {
      p.hidden = p.dataset.pane !== src;
    });
  }

  function setMessage(text, ok) {
    if (msgEl) setMsg(msgEl, text, ok);
  }

  function reset() {
    state = { filename: "", fileContent: "", lastSummary: "" };
    textEl.value = "";
    if (fileEl) fileEl.value = "";
    if (fileInfo) fileInfo.hidden = true;
    if (results) {
      results.hidden = true;
      results.innerHTML = "";
    }
    runBtn.disabled = false;
    setMessage("", true);
    setTab("text");
  }

  function showFileInfo(name, bytes) {
    if (!fileInfo) return;
    fileInfo.hidden = false;
    fileInfo.innerHTML =
      `<span><strong>${escapeHtml(name)}</strong> &middot; ${formatBytes(bytes)}</span>` +
      `<button type="button" class="ghost-btn analyst-remove">Remove</button>`;
    const remove = fileInfo.querySelector(".analyst-remove");
    if (remove) {
      remove.addEventListener("click", () => {
        if (fileEl) fileEl.value = "";
        state.fileContent = "";
        state.filename = "";
        fileInfo.hidden = true;
      });
    }
  }

  async function handleFile(file) {
    if (!file) return;
    const name = file.name || "data.csv";
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
    if (![".csv", ".txt"].includes(ext)) {
      setMessage("Unsupported file type. Use .csv or .txt.", false);
      return;
    }
    if (file.size > 1024 * 1024) {
      setMessage(
        `File too large (${formatBytes(file.size)}). Maximum is 1 MB.`,
        false
      );
      return;
    }
    try {
      state.fileContent = await readFile(file);
      state.filename = name;
      showFileInfo(name, file.size);
      setMessage("", true);
    } catch (err) {
      setMessage(err.message, false);
    }
  }

  tabs.forEach((t) =>
    t.addEventListener("click", () => setTab(t.dataset.src))
  );
  if (fileEl) {
    fileEl.addEventListener("change", (e) => handleFile(e.target.files[0]));
  }
  if (dropZone) {
    ["dragenter", "dragover"].forEach((ev) =>
      dropZone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.add("is-drag");
      })
    );
    ["dragleave", "drop"].forEach((ev) =>
      dropZone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropZone.classList.remove("is-drag");
      })
    );
    dropZone.addEventListener("drop", (e) => {
      const file = e.dataTransfer && e.dataTransfer.files[0];
      if (file) handleFile(file);
    });
  }

  async function run() {
    const activeTab = tabs.find((t) => t.classList.contains("is-active"));
    const src = activeTab ? activeTab.dataset.src : "text";
    const content = src === "file" ? state.fileContent : textEl.value;

    if (!content.trim()) {
      setMessage(
        src === "file"
          ? "Choose a file first."
          : "Paste some text or CSV data first.",
        false
      );
      return;
    }

    const bytes = new Blob([content]).size;
    if (bytes > 1024 * 1024) {
      setMessage(
        `Data too large (${formatBytes(bytes)}). Maximum is 1 MB.`,
        false
      );
      return;
    }

    runBtn.disabled = true;
    setMessage("", true);
    if (results) {
      results.hidden = false;
      results.innerHTML =
        '<div class="analyst-block analyst-check"><span class="analyst-spinner"></span> Analyzing data and building structure\u2026</div>';
    }

    try {
      const data = await api("/api/analyze", {
        method: "POST",
        body: { filename: src === "file" ? state.filename : "", content },
      });
      if (results) renderAnalysis(results, data);
      state.lastSummary = summaryForFollowUp(data);
      if (onAnalyzed) onAnalyzed(data, state.lastSummary);
      setMessage(
        data.type === "csv"
          ? `Parsed ${data.rows} rows \u00b7 ${data.columns.length} columns`
          : "Document analyzed",
        true
      );
    } catch (err) {
      if (results) {
        results.hidden = true;
        results.innerHTML = "";
      }
      setMessage(err.message, false);
    } finally {
      runBtn.disabled = false;
    }
  }

  runBtn.addEventListener("click", run);

  return {
    reset,
    run,
    getSummary() {
      return state.lastSummary;
    },
  };
}

/* ---------- Coder controller (language selector + task chips + code box) ---------- */
function createCoderController(root, onLanguageChange) {
  if (!root) return null;
  const select = root.querySelector(".coder-select");
  const tasksEl = root.querySelector(".coder-tasks");
  const codeEl = root.querySelector(".coder-code");
  const runBtn = root.querySelector(".coder-run");
  const runMsg = root.querySelector(".coder-run-msg");
  const outputEl = root.querySelector(".coder-output");
  const outputPre = root.querySelector(".coder-output-pre");
  const outputClear = root.querySelector(".coder-output-clear");
  if (!select || !tasksEl) return null;
  let tasks = [];
  let running = false;

  function lang() {
    return CODER_LANGUAGES[select.value] || CODER_LANGUAGES.auto;
  }

  function renderTasks() {
    tasks = [];
    tasksEl.innerHTML = "";
    CODER_TASKS.forEach((t) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "model-chip";
      chip.textContent = t.label;
      chip.addEventListener("click", () => {
        const active = chip.classList.toggle("is-active");
        tasks = active ? tasks.concat(t) : tasks.filter((x) => x !== t);
      });
      tasksEl.appendChild(chip);
    });
  }

  function syncCodePlaceholder() {
    if (!codeEl) return;
    const l = lang();
    const name = select.value === "auto" ? "" : `${l.label} `;
    codeEl.placeholder = `Write your ${name}code here, then press Run...`;
  }

  function setRunMessage(text, ok) {
    if (!runMsg) return;
    runMsg.textContent = text || "";
    runMsg.classList.toggle("is-ok", ok === true);
    runMsg.classList.toggle("is-error", ok === false);
  }

  function clearOutput() {
    if (outputEl) outputEl.hidden = true;
    if (outputPre) {
      outputPre.textContent = "";
      outputPre.classList.remove("has-error");
    }
    setRunMessage("");
  }

  function renderOutput(data, fallbackMs) {
    if (!outputEl || !outputPre) return;
    outputEl.hidden = false;

    const parts = [];
    if (data.error) parts.push(`Error: ${data.error}`);
    if (data.stderr) parts.push(String(data.stderr).replace(/\s+$/, ""));
    if (data.stdout) parts.push(String(data.stdout).replace(/\s+$/, ""));
    if (!parts.length) {
      parts.push(data.ok ? "(no output)" : "(no output)");
    }
    outputPre.textContent = parts.join("\n\n");
    outputPre.classList.toggle(
      "has-error",
      !!data.error || (data.exitCode != null && data.exitCode !== 0)
    );

    const ms = data.durationMs != null ? data.durationMs : fallbackMs;
    if (data.ok) setRunMessage(`Finished in ${ms} ms`, true);
    else if (data.timedOut) setRunMessage("Stopped: time limit reached", false);
    else if (data.exitCode != null) setRunMessage(`Exited with code ${data.exitCode}`, false);
    else setRunMessage("Could not run", false);

    try {
      outputEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } catch {
      /* scrollIntoView unsupported - ignore */
    }
  }

  async function runCode() {
    if (running) return;
    const code = codeEl ? codeEl.value : "";
    if (!code.trim()) {
      setRunMessage("Write some code first.", false);
      return;
    }
    running = true;
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.classList.add("is-running");
      const label = runBtn.querySelector(".run-label");
      if (label) label.textContent = "Running...";
    }
    setRunMessage("Running...", true);
    const started = performance.now();

    try {
      const res = await apiFetch("/api/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: select.value, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Run failed (${res.status})`);
      }
      renderOutput(data, Math.round(performance.now() - started));
    } catch (err) {
      renderOutput(
        { ok: false, error: reasonText(err) },
        Math.round(performance.now() - started)
      );
    } finally {
      running = false;
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.classList.remove("is-running");
        const label = runBtn.querySelector(".run-label");
        if (label) label.textContent = "Run";
      }
    }
  }

  select.addEventListener("change", () => {
    syncCodePlaceholder();
    if (onLanguageChange) onLanguageChange(lang());
  });
  if (runBtn) runBtn.addEventListener("click", runCode);
  if (outputClear) outputClear.addEventListener("click", clearOutput);
  if (codeEl) {
    codeEl.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        const start = codeEl.selectionStart;
        const end = codeEl.selectionEnd;
        codeEl.value =
          codeEl.value.slice(0, start) + "  " + codeEl.value.slice(end);
        codeEl.selectionStart = codeEl.selectionEnd = start + 2;
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        runCode();
      }
    });
  }
  renderTasks();
  syncCodePlaceholder();

  return {
    reset() {
      select.value = "auto";
      renderTasks();
      if (codeEl) codeEl.value = "";
      syncCodePlaceholder();
      clearOutput();
    },
    placeholderFor() {
      return lang().placeholder;
    },
    languageLabel() {
      return lang().label;
    },
    fence() {
      return lang().fence || "text";
    },
    codeValue() {
      return codeEl ? codeEl.value.trim() : "";
    },
    runCode,
    promptPrefix() {
      const l = lang();
      let out = l.fence
        ? `The user is working in ${l.label}. Put all code in fenced \`\`\`${l.fence} code blocks.`
        : "Choose the most suitable programming language and put all code in fenced code blocks.";
      if (tasks.length) out += " " + tasks.map((t) => t.instruction).join(" ");
      return out;
    },
  };
}

function configureModelPage(model) {
  modelIcon.textContent = model.avatar;
  modelIcon.style.background = model.accent;
  modelIcon.style.boxShadow = `0 10px 26px ${model.accent}66`;
  modelKicker.textContent = "Model";
  modelTitle.textContent = model.name;
  modelDesc.textContent = model.desc;
  if (pageModel) pageModel.style.setProperty("--hub-accent", model.accent);

  const isCreative = currentModelId === "creative";
  const isAnalyst = currentModelId === "analyst";
  const isCoder = currentModelId === "coder";
  modelExtras.hidden = !isCreative;
  analystExtras.hidden = !isAnalyst;
  if (coderExtras) coderExtras.hidden = !isCoder;

  if (isCreative && modelCreative) {
    const cfg = modelCreative.reset();
    modelInput.placeholder = cfg ? cfg.placeholder : "";
  } else if (isAnalyst) {
    if (modelAnalyst) modelAnalyst.reset();
    modelInput.placeholder = "Ask about the data (analyze a file first)...";
  } else if (isCoder && modelCoder) {
    modelCoder.reset();
    modelInput.placeholder = modelCoder.placeholderFor();
  } else {
    modelInput.placeholder = `Ask the ${model.name} model anything...`;
  }
}

/* ---------- Shared analyst helpers ---------- */
function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read the file"));
    reader.readAsText(file);
  });
}

function summaryForFollowUp(data) {
  if (data.type === "csv") {
    const cols = data.columns.map((c) => `${c.name} (${c.type})`).join(", ");
    return `Dataset with ${data.rows} rows and columns: ${cols}.`;
  }
  const t = data.text || {};
  return `Text document with ${t.words || 0} words across ${t.lines || 0} lines.`;
}

function colorWithAlpha(color, alpha) {
  const c = String(color || "").trim();
  if (c.startsWith("#")) {
    const hex =
      c.length === 4
        ? c
            .slice(1)
            .split("")
            .map((x) => x + x)
            .join("")
        : c.slice(1);
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }
  return c;
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function truncateLabel(s, n) {
  return s.length > n ? `${s.slice(0, n - 1)}\u2026` : s;
}

function formatTick(v) {
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

function drawBarChart(canvas, chart) {
  const labels = chart.labels || [];
  const values = chart.values || [];
  if (!labels.length) return;

  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 300;
  const cssH = 220;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const styles = getComputedStyle(document.documentElement);
  const muted = styles.getPropertyValue("--muted").trim() || "#9aa6c9";
  const accent = styles.getPropertyValue("--hub-accent").trim() || "#22d3ee";
  const grid = "rgba(128, 140, 180, 0.18)";

  const pad = { t: 12, r: 10, b: 48, l: 42 };
  const w = cssW - pad.l - pad.r;
  const h = cssH - pad.t - pad.b;
  const max = Math.max(...values, 0) || 1;
  const steps = 4;

  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textBaseline = "middle";

  for (let i = 0; i <= steps; i += 1) {
    const y = pad.t + (h * i) / steps;
    ctx.strokeStyle = grid;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(pad.l + w, y);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.textAlign = "right";
    ctx.fillText(formatTick(max - (max * i) / steps), pad.l - 6, y);
  }

  const n = values.length;
  const slot = w / n;
  const barW = Math.min(46, slot * 0.62);

  values.forEach((v, i) => {
    const barH = (Math.max(v, 0) / max) * h;
    const x = pad.l + slot * i + (slot - barW) / 2;
    const y = pad.t + h - barH;
    const grad = ctx.createLinearGradient(0, y, 0, pad.t + h);
    grad.addColorStop(0, accent);
    grad.addColorStop(1, colorWithAlpha(accent, 0.3));
    ctx.fillStyle = grad;
    roundRect(ctx, x, y, barW, Math.max(barH, 1), 4);
    ctx.fill();

    ctx.fillStyle = muted;
    ctx.save();
    ctx.translate(x + barW / 2, pad.t + h + 12);
    if (n > 6) {
      ctx.rotate(-Math.PI / 5);
      ctx.textAlign = "right";
    } else {
      ctx.textAlign = "center";
    }
    ctx.fillText(truncateLabel(String(labels[i]), 12), 0, 0);
    ctx.restore();
  });
}

function buildColumnsTable(columns) {
  const block = document.createElement("div");
  block.className = "analyst-block";
  const h3 = document.createElement("h3");
  h3.textContent = "Detected structure";
  const wrap = document.createElement("div");
  wrap.className = "analyst-table-wrap";
  const table = document.createElement("table");
  table.className = "analyst-table";
  const thead = document.createElement("thead");
  thead.innerHTML =
    "<tr><th>Column</th><th>Type</th><th>Missing</th><th>Unique</th><th>Details</th></tr>";
  table.appendChild(thead);
  const tbody = document.createElement("tbody");
  columns.forEach((c) => {
    let details = "-";
    if (c.type === "number") {
      details = `min ${c.min}, max ${c.max}, mean ${c.mean}`;
    } else if (c.top && c.top.length) {
      details = c.top
        .slice(0, 3)
        .map((t) => `${t.value} (${t.count})`)
        .join(", ");
    }
    const tr = document.createElement("tr");
    tr.innerHTML =
      `<td><strong>${escapeHtml(c.name)}</strong></td>` +
      `<td><span class="type-pill">${escapeHtml(c.type)}</span></td>` +
      `<td>${c.missing}</td><td>${c.unique}</td>` +
      `<td>${escapeHtml(details)}</td>`;
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
  block.append(h3, wrap);
  return block;
}

function renderAnalysis(container, data) {
  container.hidden = false;
  container.innerHTML = "";

  const stats =
    data.type === "csv"
      ? [
          ["Rows", data.rows],
          ["Columns", data.columns.length],
          ["Size", formatBytes(data.bytes)],
          ["Format", "CSV"],
        ]
      : [
          ["Words", data.text.words],
          ["Lines", data.text.lines],
          ["Characters", data.text.chars],
          ["Format", "Text"],
        ];
  const summary = document.createElement("div");
  summary.className = "analyst-summary";
  stats.forEach(([label, value]) => {
    const card = document.createElement("div");
    card.className = "analyst-stat";
    card.innerHTML = `<span>${label}</span><strong>${escapeHtml(
      String(value)
    )}</strong>`;
    summary.appendChild(card);
  });
  container.appendChild(summary);

  const insight = data.insight || {};
  const insightBlock = document.createElement("div");
  insightBlock.className = "analyst-block";
  if (insight.reply) {
    insightBlock.innerHTML = `<h3>AI structure &amp; insights</h3><div class="card-body"></div>`;
    insightBlock.querySelector(".card-body").innerHTML = formatBody(insight.reply);
  } else {
    insightBlock.innerHTML =
      `<h3>AI structure &amp; insights</h3>` +
      `<p class="creative-hint">${escapeHtml(
        insight.error || "AI insights unavailable."
      )}</p>`;
  }
  container.appendChild(insightBlock);

  if (data.columns && data.columns.length) {
    container.appendChild(buildColumnsTable(data.columns));
  }

  if (data.charts && data.charts.length) {
    const block = document.createElement("div");
    block.className = "analyst-block";
    block.innerHTML = `<h3>Charts</h3><div class="chart-grid"></div>`;
    const grid = block.querySelector(".chart-grid");
    data.charts.forEach((chart) => {
      const card = document.createElement("div");
      card.className = "chart-card";
      const title = document.createElement("h4");
      title.textContent = chart.title;
      const canvas = document.createElement("canvas");
      card.append(title, canvas);
      grid.appendChild(card);
      requestAnimationFrame(() => drawBarChart(canvas, chart));
    });
    container.appendChild(block);
  }
}

/* ---------- Instantiate the shared controllers + console sections ---------- */
const modelCreative = createCreativeController(pageModel);
const modelAnalyst = createAnalystController(pageModel, () => {
  modelInput.placeholder = "Ask a question about this data...";
});
const modelCoder = createCoderController(pageModel, () => {
  modelInput.placeholder = modelCoder.placeholderFor();
});
buildConsoleWorkspaces();

function showModelPage(id, updateHash = true) {
  const model = MODELS[id];
  if (!model) {
    showPage("models", updateHash);
    return;
  }
  currentModelId = id;
  configureModelPage(model);
  pages.forEach((p) => {
    p.hidden = p.dataset.page !== "model";
  });
  setNavActive("models");
  if (updateHash) history.replaceState(null, "", `#model-${id}`);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

document.querySelectorAll(".model-card[data-model]").forEach((card) => {
  card.addEventListener("click", () => showModelPage(card.dataset.model));
});

if (modelBack) {
  modelBack.addEventListener("click", () => showPage("models"));
}

function modelAutoGrow() {
  modelInput.style.height = "auto";
  modelInput.style.height = Math.min(modelInput.scrollHeight, 180) + "px";
}
modelInput.addEventListener("input", modelAutoGrow);
modelInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    modelForm.requestSubmit();
  }
});

async function modelRespond() {
  const prompt = modelInput.value.trim();
  if (!prompt) return;
  const model = MODELS[currentModelId];

  modelResultsHead.hidden = false;
  modelResponses.prepend(userCard(prompt));

  modelSend.disabled = true;
  modelInput.value = "";
  modelAutoGrow();

  const card = aiCard({ name: model.name, tag: model.tag, avatar: model.avatar });
  modelResponses.append(card);
  const body = card.querySelector(".card-body");

  let apiPrompt = `${model.system}\n\nUser: ${prompt}`;
  if (currentModelId === "creative" && modelCreative) {
    apiPrompt =
      `${model.system} ${modelCreative.promptPrefix()}` +
      `\n\nUser request: ${prompt}`;
  } else if (currentModelId === "coder" && modelCoder) {
    const code = modelCoder.codeValue();
    apiPrompt =
      `${model.system} ${modelCoder.promptPrefix()}` +
      (code
        ? `\n\nCode from the user:\n\`\`\`${modelCoder.fence()}\n${code}\n\`\`\``
        : "") +
      `\n\nUser: ${prompt}`;
  } else if (
    currentModelId === "analyst" &&
    modelAnalyst &&
    modelAnalyst.getSummary()
  ) {
    apiPrompt =
      `${model.system}\n\nData context: ${modelAnalyst.getSummary()}` +
      `\n\nUser: ${prompt}`;
  }

  const result = await runBox(apiPrompt);
  if (result.ok) {
    body.innerHTML = formatBody(result.reply);
  } else {
    body.innerHTML = errorText({ message: result.error });
  }
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });

  modelSend.disabled = false;
  modelInput.focus();

  saveChat(prompt, [
    {
      box: model.name,
      provider: result.provider,
      model: result.model,
      text: result.ok ? result.reply : undefined,
      status: result.ok ? "ok" : "error",
      error: result.ok ? undefined : result.error,
      latencyMs: result.latencyMs,
    },
  ]);
}

modelForm.addEventListener("submit", (e) => {
  e.preventDefault();
  modelRespond();
});

if (modelClearBtn) {
  modelClearBtn.addEventListener("click", () => {
    modelResponses.innerHTML = "";
    modelResultsHead.hidden = true;
  });
}

function routeFromHash() {
  const hash = (location.hash || "#console").slice(1);
  const modelMatch = hash.match(/^model-(.+)$/);
  const quizMatch = hash.match(/^quiz-(\d+)$/);
  if (modelMatch && MODELS[modelMatch[1]]) {
    showModelPage(modelMatch[1], false);
  } else if (quizMatch) {
    showPage("quiz", false);
    openQuizModule(Number(quizMatch[1]) - 1, false);
  } else {
    showPage(hash, false);
  }
}
window.addEventListener("hashchange", routeFromHash);

/* ---------- Settings overlay (header gear) ---------- */
const hubOverlay = document.getElementById("hubOverlay");

function openHub(name) {
  const panel = document.getElementById("hub-" + name);
  if (!panel) return;
  panel.hidden = false;
  panel.setAttribute("aria-hidden", "false");
  hubOverlay.hidden = false;
  requestAnimationFrame(() => {
    hubOverlay.classList.add("is-open");
    panel.classList.add("is-open");
  });
  document.body.style.overflow = "hidden";
}
function closeHub() {
  hubOverlay.classList.remove("is-open");
  document.querySelectorAll(".hub-panel").forEach((p) => {
    p.classList.remove("is-open");
    p.setAttribute("aria-hidden", "true");
    setTimeout(() => {
      p.hidden = true;
    }, 280);
  });
  document.body.style.overflow = "";
  setTimeout(() => {
    hubOverlay.hidden = true;
  }, 280);
}
hubOverlay.addEventListener("click", closeHub);
document.querySelectorAll("[data-close]").forEach((btn) =>
  btn.addEventListener("click", closeHub)
);
const settingsBtn = document.getElementById("settingsBtn");
if (settingsBtn) settingsBtn.addEventListener("click", () => openHub("settings"));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && hubOverlay.classList.contains("is-open")) closeHub();
});

/* Settings: delete all data */
document.getElementById("settingClearData").addEventListener("click", async () => {
  await clearAllData();
  closeHub();
});

/* ---------- Quiz (General Knowledge, split into 15 modules) ---------- */
const QUIZ_MODULES = [
  {
    id: 1,
    title: "Module 1 – GS Quiz",
    blurb: "A mixed general-knowledge warm-up.",
    questions: [
      { q: "What is the capital of Australia?", options: ["Sydney", "Canberra", "Melbourne", "Perth"], answer: 1 },
      { q: "How many continents are there on Earth?", options: ["5", "6", "7", "8"], answer: 2 },
      { q: "Which is the largest ocean on Earth?", options: ["Atlantic Ocean", "Indian Ocean", "Arctic Ocean", "Pacific Ocean"], answer: 3 },
      { q: "What is the currency of Japan?", options: ["Yuan", "Won", "Yen", "Ringgit"], answer: 2 },
      { q: "Which planet is known as the Red Planet?", options: ["Venus", "Mars", "Jupiter", "Mercury"], answer: 1 },
    ],
  },
  {
    id: 2,
    title: "Module 2 – GS Quiz",
    blurb: "World geography: rivers, mountains and deserts.",
    questions: [
      { q: "Which is the longest river in the world?", options: ["Amazon", "Nile", "Yangtze", "Mississippi"], answer: 1 },
      { q: "Mount Everest is part of which mountain range?", options: ["Andes", "Alps", "Himalayas", "Rockies"], answer: 2 },
      { q: "Which country has the largest land area?", options: ["China", "United States", "Canada", "Russia"], answer: 3 },
      { q: "The Sahara Desert is located mainly in which continent?", options: ["Asia", "Africa", "Australia", "South America"], answer: 1 },
      { q: "The Great Barrier Reef lies off the coast of which country?", options: ["Brazil", "Australia", "India", "South Africa"], answer: 1 },
    ],
  },
  {
    id: 3,
    title: "Module 3 – GS Quiz",
    blurb: "Key moments and figures from world history.",
    questions: [
      { q: "In which year did World War II end?", options: ["1943", "1944", "1945", "1946"], answer: 2 },
      { q: "Who was the first President of the United States?", options: ["Abraham Lincoln", "George Washington", "Thomas Jefferson", "John Adams"], answer: 1 },
      { q: "In which year did the French Revolution begin?", options: ["1776", "1789", "1799", "1804"], answer: 1 },
      { q: "Who commissioned the building of the Taj Mahal?", options: ["Akbar", "Shah Jahan", "Aurangzeb", "Babur"], answer: 1 },
      { q: "Which ancient civilization built the pyramids of Giza?", options: ["Romans", "Greeks", "Ancient Egyptians", "Persians"], answer: 2 },
    ],
  },
  {
    id: 4,
    title: "Module 4 – GS Quiz",
    blurb: "Everyday science and chemistry.",
    questions: [
      { q: "What is the chemical symbol for gold?", options: ["Go", "Gd", "Au", "Ag"], answer: 2 },
      { q: "Which gas do plants absorb during photosynthesis?", options: ["Oxygen", "Carbon dioxide", "Nitrogen", "Hydrogen"], answer: 1 },
      { q: "What is the approximate speed of light in a vacuum?", options: ["300,000 km/s", "150,000 km/s", "3,000 km/s", "30,000 km/s"], answer: 0 },
      { q: "Which gas is most abundant in Earth's atmosphere?", options: ["Oxygen", "Nitrogen", "Carbon dioxide", "Argon"], answer: 1 },
      { q: "What is the chemical formula of water?", options: ["CO2", "H2O", "O2", "NaCl"], answer: 1 },
    ],
  },
  {
    id: 5,
    title: "Module 5 – GS Quiz",
    blurb: "Sports, tournaments and the Olympics.",
    questions: [
      { q: "How many players from each team are on a football (soccer) field?", options: ["9", "10", "11", "12"], answer: 2 },
      { q: "The Wimbledon tournament is played in which sport?", options: ["Cricket", "Tennis", "Badminton", "Golf"], answer: 1 },
      { q: "How often are the Summer Olympic Games held?", options: ["Every 2 years", "Every 3 years", "Every 4 years", "Every 5 years"], answer: 2 },
      { q: "Which country won the 2018 FIFA World Cup?", options: ["Germany", "Brazil", "France", "Argentina"], answer: 2 },
      { q: "How many rings are on the Olympic flag?", options: ["3", "4", "5", "6"], answer: 2 },
    ],
  },
  {
    id: 6,
    title: "Module 6 – GS Quiz",
    blurb: "Books, authors and famous paintings.",
    questions: [
      { q: "Who wrote \"Romeo and Juliet\"?", options: ["Charles Dickens", "William Shakespeare", "Leo Tolstoy", "Mark Twain"], answer: 1 },
      { q: "Who painted the Mona Lisa?", options: ["Vincent van Gogh", "Pablo Picasso", "Leonardo da Vinci", "Michelangelo"], answer: 2 },
      { q: "Who wrote \"War and Peace\"?", options: ["Fyodor Dostoevsky", "Leo Tolstoy", "Anton Chekhov", "Ivan Turgenev"], answer: 1 },
      { q: "Who painted \"The Starry Night\"?", options: ["Claude Monet", "Vincent van Gogh", "Salvador Dali", "Rembrandt"], answer: 1 },
      { q: "Who wrote the Harry Potter book series?", options: ["J.R.R. Tolkien", "J.K. Rowling", "Roald Dahl", "C.S. Lewis"], answer: 1 },
    ],
  },
  {
    id: 7,
    title: "Module 7 – GS Quiz",
    blurb: "Capitals of countries around the world.",
    questions: [
      { q: "What is the capital of Canada?", options: ["Toronto", "Ottawa", "Vancouver", "Montreal"], answer: 1 },
      { q: "What is the capital of France?", options: ["Lyon", "Paris", "Marseille", "Nice"], answer: 1 },
      { q: "What is the capital of Japan?", options: ["Osaka", "Kyoto", "Tokyo", "Nagoya"], answer: 2 },
      { q: "What is the capital of Egypt?", options: ["Alexandria", "Cairo", "Giza", "Luxor"], answer: 1 },
      { q: "What is the capital of Brazil?", options: ["Rio de Janeiro", "Sao Paulo", "Brasilia", "Salvador"], answer: 2 },
    ],
  },
  {
    id: 8,
    title: "Module 8 – GS Quiz",
    blurb: "Space, planets and astronomy.",
    questions: [
      { q: "Which planet is closest to the Sun?", options: ["Venus", "Mercury", "Earth", "Mars"], answer: 1 },
      { q: "Which is the largest planet in the Solar System?", options: ["Saturn", "Neptune", "Jupiter", "Uranus"], answer: 2 },
      { q: "Who was the first person to walk on the Moon?", options: ["Buzz Aldrin", "Yuri Gagarin", "Neil Armstrong", "Michael Collins"], answer: 2 },
      { q: "Which galaxy contains our Solar System?", options: ["Andromeda", "Milky Way", "Triangulum", "Whirlpool"], answer: 1 },
      { q: "A light-year is a measure of what?", options: ["Time", "Distance", "Brightness", "Mass"], answer: 1 },
    ],
  },
  {
    id: 9,
    title: "Module 9 – GS Quiz",
    blurb: "Computers, the internet and technology.",
    questions: [
      { q: "Who is often called the father of the computer?", options: ["Alan Turing", "Charles Babbage", "Bill Gates", "Tim Berners-Lee"], answer: 1 },
      { q: "What does \"CPU\" stand for?", options: ["Central Processing Unit", "Computer Personal Unit", "Central Program Utility", "Control Processing Unit"], answer: 0 },
      { q: "Who invented the World Wide Web?", options: ["Steve Jobs", "Tim Berners-Lee", "Linus Torvalds", "Jeff Bezos"], answer: 1 },
      { q: "What does \"WWW\" stand for?", options: ["World Wide Web", "Web World Wide", "Wide World Web", "World Web Wide"], answer: 0 },
      { q: "Which company developed the Android operating system?", options: ["Apple", "Microsoft", "Google", "Samsung"], answer: 2 },
    ],
  },
  {
    id: 10,
    title: "Module 10 – GS Quiz",
    blurb: "The human body and healthy living.",
    questions: [
      { q: "How many bones are in the adult human body?", options: ["206", "201", "212", "198"], answer: 0 },
      { q: "Which organ pumps blood around the body?", options: ["Liver", "Heart", "Lungs", "Kidney"], answer: 1 },
      { q: "What is the largest organ of the human body?", options: ["Liver", "Skin", "Brain", "Lungs"], answer: 1 },
      { q: "How many chambers does the human heart have?", options: ["2", "3", "4", "5"], answer: 2 },
      { q: "Which vitamin is produced when skin is exposed to sunlight?", options: ["Vitamin A", "Vitamin B12", "Vitamin C", "Vitamin D"], answer: 3 },
    ],
  },
  {
    id: 11,
    title: "Module 11 – GS Quiz",
    blurb: "Money, markets and the economy.",
    questions: [
      { q: "What is the currency of the United States?", options: ["Euro", "Dollar", "Pound", "Yen"], answer: 1 },
      { q: "What does \"GDP\" stand for?", options: ["Gross Domestic Product", "General Domestic Price", "Gross Development Plan", "Global Domestic Product"], answer: 0 },
      { q: "Which organization deals with the rules of global trade?", options: ["WHO", "WTO", "UNESCO", "IMF"], answer: 1 },
      { q: "What is the fundamental economic problem?", options: ["Inflation", "Scarcity", "Taxes", "Unemployment"], answer: 1 },
      { q: "Which of these belongs to the primary sector of the economy?", options: ["Manufacturing", "Agriculture", "Banking", "Tourism"], answer: 1 },
    ],
  },
  {
    id: 12,
    title: "Module 12 – GS Quiz",
    blurb: "Environment, climate and nature.",
    questions: [
      { q: "Which gas is a leading cause of the greenhouse effect?", options: ["Oxygen", "Carbon dioxide", "Nitrogen", "Helium"], answer: 1 },
      { q: "What is the largest animal on Earth?", options: ["Elephant", "Blue whale", "Giraffe", "Great white shark"], answer: 1 },
      { q: "What is the process by which plants make their food?", options: ["Respiration", "Photosynthesis", "Digestion", "Transpiration"], answer: 1 },
      { q: "Which layer of the atmosphere protects us from UV rays?", options: ["Troposphere", "Ozone layer", "Mesosphere", "Thermosphere"], answer: 1 },
      { q: "Which is the tallest species of tree?", options: ["Oak", "Redwood", "Pine", "Maple"], answer: 1 },
    ],
  },
  {
    id: 13,
    title: "Module 13 – GS Quiz",
    blurb: "Famous landmarks and monuments.",
    questions: [
      { q: "In which city is the Eiffel Tower located?", options: ["London", "Paris", "Rome", "Berlin"], answer: 1 },
      { q: "The Statue of Liberty was gifted to the USA by which country?", options: ["Britain", "France", "Spain", "Italy"], answer: 1 },
      { q: "The Great Wall is located in which country?", options: ["Japan", "China", "India", "Mongolia"], answer: 1 },
      { q: "In which city is the Colosseum located?", options: ["Athens", "Rome", "Istanbul", "Cairo"], answer: 1 },
      { q: "Machu Picchu is located in which country?", options: ["Mexico", "Peru", "Chile", "Bolivia"], answer: 1 },
    ],
  },
  {
    id: 14,
    title: "Module 14 – GS Quiz",
    blurb: "Great inventions and discoveries.",
    questions: [
      { q: "Who is credited with inventing the telephone?", options: ["Thomas Edison", "Alexander Graham Bell", "Nikola Tesla", "Guglielmo Marconi"], answer: 1 },
      { q: "Who discovered penicillin?", options: ["Louis Pasteur", "Alexander Fleming", "Marie Curie", "Robert Koch"], answer: 1 },
      { q: "Who developed the theory of relativity?", options: ["Isaac Newton", "Albert Einstein", "Galileo Galilei", "Stephen Hawking"], answer: 1 },
      { q: "Who invented the first practical light bulb?", options: ["Thomas Edison", "James Watt", "Michael Faraday", "Benjamin Franklin"], answer: 0 },
      { q: "Who formulated the law of universal gravitation?", options: ["Albert Einstein", "Isaac Newton", "Galileo Galilei", "Johannes Kepler"], answer: 1 },
    ],
  },
  {
    id: 15,
    title: "Module 15 – GS Quiz",
    blurb: "A fun mixed bag to finish the course.",
    questions: [
      { q: "How many sides does a hexagon have?", options: ["5", "6", "7", "8"], answer: 1 },
      { q: "What is the hardest natural substance on Earth?", options: ["Gold", "Iron", "Diamond", "Quartz"], answer: 2 },
      { q: "Which animal is known as the \"ship of the desert\"?", options: ["Horse", "Camel", "Elephant", "Donkey"], answer: 1 },
      { q: "How many colours are in a rainbow?", options: ["5", "6", "7", "8"], answer: 2 },
      { q: "What is the national bird of the United States?", options: ["Bald eagle", "Falcon", "Hawk", "Owl"], answer: 0 },
    ],
  },
];

const QUIZ_BEST_KEY = "aivora.quiz.best";

const quizModulesEl = document.getElementById("quizModules");
const quizRunner = document.getElementById("quizRunner");
const quizLead = document.getElementById("quizLead");
const quizBack = document.getElementById("quizBack");
const quizModuleName = document.getElementById("quizModuleName");
const quizStep = document.getElementById("quizStep");
const quizScoreEl = document.getElementById("quizScore");
const quizQuestion = document.getElementById("quizQuestion");
const quizOptions = document.getElementById("quizOptions");
const quizMsg = document.getElementById("quizMsg");
const quizNext = document.getElementById("quizNext");
const quizBarFill = document.getElementById("quizBarFill");

let activeModule = null;
let activeQuestions = [];
let quizIndex = 0;
let quizScore = 0;
let quizLocked = false;
let quizLoaded = false;
let serverQuizBest = {};

// Pull best scores saved in the database for the signed-in user.
async function loadQuizBest() {
  if (!getToken()) {
    serverQuizBest = {};
    return;
  }
  try {
    const data = await api("/api/quiz/best");
    serverQuizBest = data.best || {};
  } catch {
    serverQuizBest = {};
  }
}

function renderQuizModules() {
  if (!quizModulesEl) return;
  const best = readStore(QUIZ_BEST_KEY, {});
  quizModulesEl.innerHTML = "";
  QUIZ_MODULES.forEach((mod, index) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "quiz-module";

    const num = document.createElement("span");
    num.className = "quiz-module-num";
    num.textContent = String(index + 1);

    const body = document.createElement("span");
    body.className = "quiz-module-body";
    const title = document.createElement("span");
    title.className = "quiz-module-title";
    title.textContent = mod.title;
    const meta = document.createElement("span");
    meta.className = "quiz-module-meta";
    const total = mod.questions.length;
    const localScore = best[mod.id];
    const server = serverQuizBest[String(mod.id)];
    const serverScore = server && typeof server.best === "number" ? server.best : -1;
    const bestScore = Math.max(
      typeof localScore === "number" ? localScore : -1,
      serverScore
    );
    meta.textContent =
      `${total} questions` +
      (bestScore >= 0 ? ` · Best ${bestScore}/${total}` : " · Not attempted");
    const blurb = document.createElement("span");
    blurb.className = "quiz-module-blurb";
    blurb.textContent = mod.blurb;
    body.append(title, meta, blurb);
    btn.append(num, body);
    btn.addEventListener("click", () => openQuizModule(index));
    quizModulesEl.appendChild(btn);
  });
}

function showQuizModules(updateHash = true) {
  if (quizRunner) quizRunner.hidden = true;
  if (quizLead) quizLead.hidden = false;
  if (quizModulesEl) quizModulesEl.hidden = false;
  renderQuizModules();
  if (updateHash) history.replaceState(null, "", "#quiz");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openQuizModule(index, updateHash = true) {
  const mod = QUIZ_MODULES[index];
  if (!mod) return;
  pages.forEach((p) => {
    p.hidden = p.dataset.page !== "quiz";
  });
  setNavActive("quiz");
  startQuizModule(index);
  if (updateHash) history.pushState(null, "", `#quiz-${mod.id}`);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function startQuizModule(index) {
  activeModule = QUIZ_MODULES[index];
  if (!activeModule) return;
  activeQuestions = activeModule.questions;
  quizIndex = 0;
  quizScore = 0;
  if (quizModulesEl) quizModulesEl.hidden = true;
  if (quizLead) quizLead.hidden = true;
  if (quizRunner) quizRunner.hidden = false;
  if (quizModuleName) quizModuleName.textContent = activeModule.title;
  renderQuiz();
}

function renderQuiz() {
  quizLocked = false;
  const item = activeQuestions[quizIndex];
  if (!item) return;
  quizStep.textContent = `Question ${quizIndex + 1} of ${activeQuestions.length}`;
  quizScoreEl.textContent = `Score: ${quizScore}`;
  quizQuestion.textContent = item.q;
  quizMsg.textContent = "";
  quizNext.hidden = true;
  quizOptions.innerHTML = "";
  if (quizBarFill) {
    quizBarFill.style.width = `${(quizIndex / activeQuestions.length) * 100}%`;
  }
  item.options.forEach((opt, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "quiz-opt";
    const key = document.createElement("span");
    key.className = "quiz-key";
    key.textContent = String.fromCharCode(65 + i);
    const label = document.createElement("span");
    label.className = "quiz-opt-label";
    label.textContent = opt;
    btn.append(key, label);
    btn.addEventListener("click", () => answerQuiz(i, btn));
    quizOptions.appendChild(btn);
  });
}

function answerQuiz(choice, btn) {
  if (quizLocked) return;
  quizLocked = true;
  const item = activeQuestions[quizIndex];
  Array.from(quizOptions.children).forEach((b, i) => {
    b.disabled = true;
    if (i === item.answer) b.classList.add("correct");
  });
  if (choice === item.answer) {
    quizScore += 1;
    quizMsg.textContent = "Correct!";
  } else {
    btn.classList.add("wrong");
    quizMsg.textContent = "Not quite.";
  }
  quizScoreEl.textContent = `Score: ${quizScore}`;
  quizNext.hidden = false;
  quizNext.textContent =
    quizIndex === activeQuestions.length - 1 ? "See result" : "Next";
}

function finishQuiz() {
  const total = activeQuestions.length;
  quizStep.textContent = "Quiz complete";
  quizScoreEl.textContent = `Score: ${quizScore}`;
  quizQuestion.textContent = "";
  quizMsg.textContent = "";
  quizNext.hidden = true;
  quizOptions.innerHTML = "";
  if (quizBarFill) quizBarFill.style.width = "100%";

  const best = readStore(QUIZ_BEST_KEY, {});
  if (typeof best[activeModule.id] !== "number" || quizScore > best[activeModule.id]) {
    best[activeModule.id] = quizScore;
    writeStore(QUIZ_BEST_KEY, best);
  }

  logActivity("quiz", "complete", {
    refId: String(activeModule.id),
    title: activeModule.title,
    meta: { score: quizScore, total },
  });
  const prev = serverQuizBest[String(activeModule.id)];
  if (!prev || quizScore > prev.best) {
    serverQuizBest[String(activeModule.id)] = { best: quizScore, total };
  }

  const wrap = document.createElement("div");
  wrap.className = "quiz-result";
  const score = document.createElement("strong");
  score.textContent = `${quizScore} / ${total}`;
  const msg = document.createElement("p");
  msg.textContent =
    quizScore === total
      ? "Perfect! You aced it."
      : quizScore >= total / 2
      ? "Nice work!"
      : "Keep practising!";
  const again = document.createElement("button");
  again.type = "button";
  again.className = "send-btn";
  again.textContent = "Play again";
  again.addEventListener("click", () => {
    quizIndex = 0;
    quizScore = 0;
    renderQuiz();
  });
  const back = document.createElement("button");
  back.type = "button";
  back.className = "quiz-back quiz-back-inline";
  back.textContent = "Back to modules";
  back.addEventListener("click", () => showQuizModules());
  wrap.append(score, msg, again, back);
  quizOptions.appendChild(wrap);
}

if (quizNext) {
  quizNext.addEventListener("click", () => {
    if (quizIndex === activeQuestions.length - 1) {
      finishQuiz();
    } else {
      quizIndex += 1;
      renderQuiz();
    }
  });
}
if (quizBack) {
  quizBack.addEventListener("click", () => showQuizModules());
}

function initQuiz() {
  if (quizLoaded || !quizModulesEl) return;
  quizLoaded = true;
  loadQuizBest().then(renderQuizModules);
}

/* ---------- Entertainment hub (clickable categories + media browsers) ----------
   Every category shares the same layout: a search bar at the top, a grid of
   cards, and a detail view with a trailer, audio preview or episode player. */
const ENT_CATEGORIES = {
  movie: {
    type: "Movie",
    heading: "Trending movies",
    lead: "Browse trending movies, search any title, and watch trailers.",
    search: "Search movies\u2026",
    trend: "Trending now",
    link: "View on IMDb",
  },
  music: {
    type: "Music",
    heading: "Popular music",
    lead: "Popular songs right now \u2014 search any track and play a preview.",
    search: "Search music\u2026",
    trend: "Popular songs",
    link: "Listen on Apple Music",
  },
  game: {
    type: "Game",
    heading: "Popular games",
    lead: "Popular free-to-play games \u2014 search by title and jump in.",
    search: "Search games\u2026",
    trend: "Popular games",
    link: "Visit game page",
  },
  book: {
    type: "Book",
    heading: "Popular books",
    lead: "Trending books \u2014 search by title or author.",
    search: "Search books\u2026",
    trend: "Trending books",
    link: "View on Open Library",
  },
  podcast: {
    type: "Podcast",
    heading: "Podcast platform",
    lead: "Top podcasts with episode players \u2014 search to find your next show.",
    search: "Search podcasts\u2026",
    trend: "Top podcasts",
    link: "Open in Apple Podcasts",
  },
  series: {
    type: "Series",
    heading: "Popular series",
    lead: "Trending TV series \u2014 search any show and watch trailers.",
    search: "Search series\u2026",
    trend: "Trending shows",
    link: "View on IMDb",
  },
};

const entBrowse = document.getElementById("entBrowse");
const entGrid = document.getElementById("entGrid");
const entDetail = document.getElementById("entDetail");

function closeEntDetail() {
  if (!entDetail) return;
  entDetail.hidden = true;
  entDetail.innerHTML = "";
  if (entBrowse) entBrowse.hidden = false;
}

function entDetailHeader(cat) {
  const head = document.createElement("div");
  head.className = "ent-detail-head";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "ghost-btn ent-back";
  back.textContent = "Back";
  const titles = document.createElement("div");
  titles.className = "hub-panel-title";
  const kicker = document.createElement("span");
  kicker.className = "hub-kicker";
  kicker.textContent = "Entertainment";
  const h2 = document.createElement("h2");
  h2.textContent = cat.heading;
  titles.append(kicker, h2);
  head.append(back, titles);
  return head;
}

function openEntCategory(key) {
  const cat = ENT_CATEGORIES[key];
  if (!cat || !entDetail) return;
  if (entBrowse) entBrowse.hidden = true;
  entDetail.hidden = false;
  entDetail.innerHTML = "";
  renderMediaBrowser(key, cat);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderMediaBrowser(key, cat) {
  entDetail.appendChild(entDetailHeader(cat));

  const lead = document.createElement("p");
  lead.className = "hub-lead";
  lead.textContent = cat.lead;

  const search = document.createElement("form");
  search.className = "movie-search";
  const input = document.createElement("input");
  input.type = "search";
  input.className = "movie-query";
  input.placeholder = cat.search;
  input.autocomplete = "off";
  input.setAttribute("aria-label", cat.search);
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "send-btn";
  submit.textContent = "Search";
  search.append(input, submit);

  const status = document.createElement("p");
  status.className = "movie-status";
  const grid = document.createElement("div");
  grid.className = "movie-grid";
  const player = document.createElement("div");
  player.className = "movie-player";
  player.hidden = true;

  entDetail.append(lead, search, status, grid, player);

  search.addEventListener("submit", (e) => {
    e.preventDefault();
    loadMedia(key, cat, input.value.trim(), status, grid, player);
  });
  grid.addEventListener("click", (e) => {
    const card = e.target.closest(".movie-card");
    if (card && card.dataset.id) showMedia(key, cat, card.dataset.id, player);
  });

  loadMedia(key, cat, "", status, grid, player);
}

async function loadMedia(key, cat, query, status, grid, player) {
  status.textContent = query
    ? `Searching \u201C${query}\u201D\u2026`
    : `Loading ${cat.trend.toLowerCase()}\u2026`;
  grid.innerHTML = "";
  player.hidden = true;
  player.innerHTML = "";
  try {
    const res = await apiFetch(
      `/api/media/${encodeURIComponent(key)}` +
        (query ? `?q=${encodeURIComponent(query)}` : "")
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not load results");
    const results = data.results || [];
    if (!results.length) {
      status.textContent = query
        ? `No results for \u201C${query}\u201D.`
        : "Nothing available right now.";
      return;
    }
    status.textContent = query
      ? `${results.length} result${results.length === 1 ? "" : "s"} for \u201C${query}\u201D`
      : cat.trend;
    results.forEach((item) => grid.appendChild(mediaCard(item)));
  } catch (err) {
    status.textContent = err.message;
  }
}

function mediaCard(item) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "movie-card";
  card.dataset.id = item.id;

  const poster = document.createElement("div");
  poster.className = "movie-poster";
  if (item.image) {
    const img = document.createElement("img");
    img.src = item.image;
    img.alt = item.title ? `${item.title} cover` : "cover";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    poster.appendChild(img);
  } else {
    poster.classList.add("is-empty");
    poster.textContent = (item.title || "?").charAt(0).toUpperCase();
  }

  const body = document.createElement("div");
  body.className = "movie-body";
  const h3 = document.createElement("h3");
  h3.textContent = item.title || "Untitled";
  body.appendChild(h3);
  if (item.subtitle) {
    const sub = document.createElement("p");
    sub.className = "movie-sub";
    sub.textContent = item.subtitle;
    body.appendChild(sub);
  }
  const meta = document.createElement("div");
  meta.className = "movie-meta";
  if (typeof item.rating === "number") {
    const rating = document.createElement("span");
    rating.className = "movie-rating";
    rating.textContent = `\u2605 ${item.rating.toFixed(1)}`;
    meta.appendChild(rating);
  }
  if (item.year) {
    const year = document.createElement("span");
    year.className = "movie-year";
    year.textContent = item.year;
    meta.appendChild(year);
  }
  if (meta.childNodes.length) body.appendChild(meta);
  if (item.overview) {
    const p = document.createElement("p");
    p.className = "movie-overview";
    p.textContent = item.overview;
    body.appendChild(p);
  }
  card.append(poster, body);
  return card;
}

function mediaNote(text) {
  const p = document.createElement("p");
  p.className = "movie-status";
  p.textContent = text;
  return p;
}

function mediaLink(href, text) {
  const a = document.createElement("a");
  a.className = "ghost-btn media-link";
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = text;
  return a;
}

function formatDuration(ms) {
  if (!ms || ms < 0) return "";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function renderPodcastEpisodes(item) {
  const wrap = document.createElement("div");
  wrap.className = "podcast-episodes";
  const title = document.createElement("h4");
  title.textContent = "Latest episodes";
  wrap.appendChild(title);
  const episodes = Array.isArray(item.episodes) ? item.episodes : [];
  if (!episodes.length) {
    wrap.appendChild(mediaNote("No episodes available."));
    return wrap;
  }
  episodes.forEach((ep) => {
    const row = document.createElement("div");
    row.className = "episode";
    const info = document.createElement("div");
    info.className = "episode-info";
    const h5 = document.createElement("h5");
    h5.textContent = ep.title;
    info.appendChild(h5);
    const meta = [ep.date, formatDuration(ep.durationMs)].filter(Boolean).join(" \u00B7 ");
    if (meta) {
      const p = document.createElement("p");
      p.className = "episode-meta";
      p.textContent = meta;
      info.appendChild(p);
    }
    if (ep.description) {
      const p = document.createElement("p");
      p.className = "episode-desc";
      p.textContent = ep.description;
      info.appendChild(p);
    }
    row.appendChild(info);
    if (ep.audioUrl) {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "none";
      audio.className = "media-audio";
      audio.src = ep.audioUrl;
      row.appendChild(audio);
    }
    wrap.appendChild(row);
  });
  return wrap;
}

function renderMediaBody(key, cat, item, player) {
  if (item.overview) {
    const p = document.createElement("p");
    p.className = "media-overview";
    p.textContent = item.overview;
    player.appendChild(p);
  }

  if (key === "movie" || key === "series") {
    if (item.trailerKey) {
      const frame = document.createElement("div");
      frame.className = "trailer-frame";
      const iframe = document.createElement("iframe");
      iframe.src = `https://www.youtube.com/embed/${encodeURIComponent(item.trailerKey)}`;
      iframe.title = `${item.title} trailer`;
      iframe.allow =
        "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
      iframe.allowFullscreen = true;
      frame.appendChild(iframe);
      player.appendChild(frame);
    } else {
      player.appendChild(mediaNote("No trailer available for this title."));
    }
  } else if (key === "music") {
    if (item.previewUrl) {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "none";
      audio.className = "media-audio";
      audio.src = item.previewUrl;
      player.appendChild(audio);
    }
  } else if (key === "podcast") {
    player.appendChild(renderPodcastEpisodes(item));
  }

  if (item.url) player.appendChild(mediaLink(item.url, cat.link));
}

async function showMedia(key, cat, id, player) {
  player.hidden = false;
  player.innerHTML = "";
  player.appendChild(mediaNote("Loading\u2026"));
  try {
    const res = await apiFetch(
      `/api/media/${encodeURIComponent(key)}/${encodeURIComponent(id)}`
    );
    const item = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(item.error || "Could not load item");
    player.innerHTML = "";

    const head = document.createElement("div");
    head.className = "media-head";
    if (item.image) {
      const img = document.createElement("img");
      img.className = "media-thumb";
      img.src = item.image;
      img.alt = item.title || "cover";
      img.referrerPolicy = "no-referrer";
      head.appendChild(img);
    }
    const headText = document.createElement("div");
    headText.className = "media-head-text";
    const h3 = document.createElement("h3");
    h3.textContent = item.title || "Untitled";
    headText.appendChild(h3);
    if (item.subtitle) {
      const sub = document.createElement("p");
      sub.className = "media-sub";
      sub.textContent = item.subtitle;
      headText.appendChild(sub);
    }
    const bits = [];
    if (item.year) bits.push(item.year);
    if (typeof item.rating === "number") bits.push(`\u2605 ${item.rating.toFixed(1)}`);
    if (Array.isArray(item.tags) && item.tags.length)
      bits.push(item.tags.slice(0, 3).join(", "));
    if (bits.length) {
      const meta = document.createElement("p");
      meta.className = "media-meta";
      meta.textContent = bits.join(" \u00B7 ");
      headText.appendChild(meta);
    }
    // Save / bookmark button (signed-in users only).
    if (getToken()) {
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "ghost-btn media-save";
      const setSaveLabel = () => {
        const saved = isBookmarked(key, String(id));
        saveBtn.textContent = saved ? "\u2605 Saved" : "\u2606 Save";
        saveBtn.title = saved ? "Remove bookmark" : "Save to your list";
        saveBtn.classList.toggle("is-saved", saved);
      };
      setSaveLabel();
      saveBtn.addEventListener("click", async () => {
        saveBtn.disabled = true;
        await toggleBookmark({
          section: key,
          refId: String(id),
          title: item.title || "Untitled",
          subtitle: item.subtitle || "",
          image: item.image || "",
          url: item.url || "",
        });
        setSaveLabel();
        saveBtn.disabled = false;
      });
      headText.appendChild(saveBtn);
    }
    head.appendChild(headText);
    player.appendChild(head);

    logActivity(key, "view", { refId: String(id), title: item.title });

    renderMediaBody(key, cat, item, player);
    player.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (err) {
    player.innerHTML = "";
    player.appendChild(mediaNote(err.message));
  }
}

if (entGrid) {
  entGrid.addEventListener("click", (e) => {
    const card = e.target.closest(".ent-card");
    if (card && card.dataset.cat) openEntCategory(card.dataset.cat);
  });
}
if (entDetail) {
  entDetail.addEventListener("click", (e) => {
    if (e.target.closest(".ent-back")) closeEntDetail();
  });
}

/* ---------- News ---------- */
const NEWS_DEFAULT = "top";
const newsSearch = document.getElementById("newsSearch");
const newsQuery = document.getElementById("newsQuery");
const newsFilters = document.getElementById("newsFilters");
const newsList = document.getElementById("newsList");
const newsStatus = document.getElementById("newsStatus");
let newsSection = NEWS_DEFAULT;
let newsLoaded = false;

function relativeTime(value) {
  const then = Date.parse(value);
  if (!then) return "";
  const diff = Math.max(0, Date.now() - then);
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function newsCard(item) {
  const li = document.createElement("li");
  li.className = "news-item";

  const link = document.createElement("a");
  link.className = "news-link";
  link.href = item.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";

  const avatar = document.createElement("span");
  avatar.className = "news-avatar";
  avatar.setAttribute("aria-hidden", "true");
  avatar.textContent = (item.source || "N").trim().charAt(0).toUpperCase();

  const info = document.createElement("div");
  info.className = "news-info";

  const source = document.createElement("span");
  source.className = "news-source";
  source.textContent = item.source;

  const title = document.createElement("h3");
  title.textContent = item.title;

  const meta = document.createElement("div");
  meta.className = "news-meta";
  const time = document.createElement("time");
  time.textContent = relativeTime(item.publishedAt);
  const chip = document.createElement("span");
  chip.className = "news-chip";
  chip.textContent = item.section;
  meta.append(time, chip);

  info.append(source, title, meta);
  link.append(avatar, info);
  li.appendChild(link);

  if (getToken() && item.url) {
    const save = document.createElement("button");
    save.type = "button";
    save.className = "ghost-btn news-save";
    const setLabel = () => {
      const saved = isBookmarked("news", item.url);
      save.textContent = saved ? "\u2605" : "\u2606";
      save.title = saved ? "Remove bookmark" : "Save article";
      save.setAttribute("aria-label", saved ? "Remove bookmark" : "Save article");
      save.classList.toggle("is-saved", saved);
    };
    setLabel();
    save.addEventListener("click", async (e) => {
      e.preventDefault();
      save.disabled = true;
      await toggleBookmark({
        section: "news",
        refId: item.url,
        title: item.title,
        subtitle: item.source,
        url: item.url,
      });
      setLabel();
      save.disabled = false;
    });
    li.appendChild(save);
  }
  return li;
}

function renderNewsFilters(sections) {
  if (!newsFilters || newsFilters.childElementCount || !sections.length) return;
  sections.forEach((s) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "news-filter";
    btn.dataset.section = s.key;
    btn.textContent = s.name;
    btn.addEventListener("click", () => {
      if (newsQuery) newsQuery.value = "";
      if (s.key !== newsSection) loadNews(s.key);
      else updateNewsFilters();
    });
    newsFilters.appendChild(btn);
  });
}

function updateNewsFilters() {
  if (!newsFilters) return;
  newsFilters.querySelectorAll(".news-filter").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.section === newsSection);
    btn.setAttribute("aria-selected", String(btn.dataset.section === newsSection));
  });
}

async function loadNews(section, query = "") {
  newsSection = section;
  updateNewsFilters();
  newsList.innerHTML = "";
  newsStatus.hidden = false;
  newsStatus.textContent = query ? `Searching “${query}”…` : "Loading news…";
  try {
    const params = query
      ? `q=${encodeURIComponent(query)}`
      : `section=${encodeURIComponent(section)}`;
    const res = await apiFetch(`/api/news?${params}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not load news");
    renderNewsFilters(data.sections || []);
    updateNewsFilters();
    const items = data.items || [];
    if (!items.length) {
      newsStatus.textContent = query
        ? `No headlines found for “${query}”.`
        : "No headlines available right now.";
      return;
    }
    newsStatus.hidden = true;
    items.forEach((item) => newsList.appendChild(newsCard(item)));
    logActivity("news", query ? "search" : "browse", {
      refId: query || section,
      title: data.label,
    });
  } catch (err) {
    newsStatus.textContent = `Could not load news: ${err.message}`;
  }
}

if (newsSearch) {
  newsSearch.addEventListener("submit", (e) => {
    e.preventDefault();
    const query = newsQuery.value.trim();
    if (query) loadNews("", query);
    else loadNews(newsSection || NEWS_DEFAULT);
  });
}

/* ---------- Study ---------- */
const STUDY_STREAMS = {
  science: {
    name: "Science",
    fields: {
      physics: {
        name: "Physics",
        wiki: "Physics",
        blurb: "The study of matter, energy, motion, and the forces that govern the universe.",
        topics: ["Mechanics", "Thermodynamics", "Electromagnetism", "Optics", "Quantum Mechanics"],
        careers: ["Research Scientist", "Data Analyst", "Aerospace Engineer", "Professor"],
        degrees: ["B.Sc. Physics", "M.Sc. Physics", "B.Tech Engineering Physics"],
      },
      chemistry: {
        name: "Chemistry",
        wiki: "Chemistry",
        blurb: "The science of substances — their composition, structure, and reactions.",
        topics: ["Organic Chemistry", "Inorganic Chemistry", "Physical Chemistry", "Analytical Chemistry", "Biochemistry"],
        careers: ["Chemist", "Pharmacologist", "Quality Analyst", "Lab Scientist"],
        degrees: ["B.Sc. Chemistry", "M.Sc. Chemistry", "B.Pharm"],
      },
      biology: {
        name: "Biology",
        wiki: "Biology",
        blurb: "The study of living organisms and the processes of life.",
        topics: ["Cell Biology", "Genetics", "Ecology", "Human Anatomy", "Microbiology"],
        careers: ["Biologist", "Geneticist", "Environmental Scientist", "Research Analyst"],
        degrees: ["B.Sc. Biology", "M.Sc. Biotechnology", "B.Sc. Zoology"],
      },
      mathematics: {
        name: "Mathematics",
        wiki: "Mathematics",
        blurb: "The study of numbers, quantity, structure, and patterns.",
        topics: ["Algebra", "Calculus", "Statistics", "Geometry", "Discrete Mathematics"],
        careers: ["Data Scientist", "Actuary", "Statistician", "Quant Analyst"],
        degrees: ["B.Sc. Mathematics", "M.Sc. Statistics", "B.Sc. Applied Mathematics"],
      },
    },
  },
  commerce: {
    name: "Commerce",
    fields: {
      accountancy: {
        name: "Accountancy",
        wiki: "Accounting",
        blurb: "Recording, analysing, and reporting financial transactions.",
        topics: ["Financial Accounting", "Cost Accounting", "Taxation", "Auditing", "Financial Reporting"],
        careers: ["Accountant", "Auditor", "Tax Consultant", "Financial Analyst"],
        degrees: ["B.Com.", "M.Com.", "Chartered Accountant (CA)"],
      },
      economics: {
        name: "Economics",
        wiki: "Economics",
        blurb: "How people, businesses, and governments allocate resources.",
        topics: ["Microeconomics", "Macroeconomics", "Econometrics", "Public Finance", "Development Economics"],
        careers: ["Economist", "Policy Analyst", "Investment Analyst", "Banker"],
        degrees: ["B.A. Economics", "M.A. Economics", "B.Sc. Economics"],
      },
      business: {
        name: "Business Studies",
        wiki: "Business studies",
        blurb: "The principles of running and managing organisations.",
        topics: ["Management Principles", "Marketing", "Finance", "Entrepreneurship", "Business Law"],
        careers: ["Business Analyst", "Entrepreneur", "Operations Manager", "Consultant"],
        degrees: ["BBA", "B.Com.", "MBA"],
      },
    },
  },
  arts: {
    name: "Arts & Humanities",
    fields: {
      history: {
        name: "History",
        wiki: "History",
        blurb: "The study of past events, people, and civilisations.",
        topics: ["Ancient History", "Medieval History", "Modern History", "World History", "Historiography"],
        careers: ["Historian", "Archivist", "Civil Services", "Teacher"],
        degrees: ["B.A. History", "M.A. History", "B.Ed."],
      },
      psychology: {
        name: "Psychology",
        wiki: "Psychology",
        blurb: "The scientific study of the mind and behaviour.",
        topics: ["Cognitive Psychology", "Developmental Psychology", "Social Psychology", "Clinical Psychology", "Research Methods"],
        careers: ["Psychologist", "Counsellor", "HR Specialist", "Researcher"],
        degrees: ["B.A. Psychology", "M.A. Psychology", "M.Sc. Clinical Psychology"],
      },
      literature: {
        name: "Literature",
        wiki: "Literature",
        blurb: "The study of written works and literary analysis.",
        topics: ["Poetry", "Fiction", "Drama", "Literary Criticism", "Comparative Literature"],
        careers: ["Writer", "Editor", "Content Strategist", "Teacher"],
        degrees: ["B.A. English", "M.A. English", "B.Ed."],
      },
    },
  },
  engineering: {
    name: "Engineering & Tech",
    fields: {
      cs: {
        name: "Computer Science",
        wiki: "Computer science",
        blurb: "The study of computation, algorithms, and software systems.",
        topics: ["Data Structures", "Algorithms", "Operating Systems", "Databases", "Machine Learning"],
        careers: ["Software Engineer", "Data Scientist", "DevOps Engineer", "Security Analyst"],
        degrees: ["B.Tech CSE", "B.Sc. Computer Science", "M.Tech CSE"],
      },
      mechanical: {
        name: "Mechanical Engineering",
        wiki: "Mechanical engineering",
        blurb: "The design and manufacture of machines and mechanical systems.",
        topics: ["Thermodynamics", "Fluid Mechanics", "Machine Design", "Manufacturing", "Robotics"],
        careers: ["Design Engineer", "Production Engineer", "Automotive Engineer", "CAD Engineer"],
        degrees: ["B.Tech Mechanical", "M.Tech Mechanical", "B.E. Mechanical"],
      },
      electrical: {
        name: "Electrical Engineering",
        wiki: "Electrical engineering",
        blurb: "The study of electricity, electronics, and electromagnetism.",
        topics: ["Circuit Theory", "Power Systems", "Control Systems", "Electrical Machines", "Signals & Systems"],
        careers: ["Electrical Engineer", "Power Engineer", "Control Engineer", "Project Engineer"],
        degrees: ["B.Tech Electrical", "M.Tech Electrical", "B.E. Electrical"],
      },
    },
  },
  medical: {
    name: "Medical & Health",
    fields: {
      medicine: {
        name: "Medicine",
        wiki: "Medicine",
        blurb: "The science and practice of diagnosing and treating disease.",
        topics: ["Anatomy", "Physiology", "Pathology", "Pharmacology", "Clinical Practice"],
        careers: ["Physician", "Surgeon", "Researcher", "Specialist"],
        degrees: ["MBBS", "MD", "MS"],
      },
      nursing: {
        name: "Nursing",
        wiki: "Nursing",
        blurb: "Patient care, health promotion, and clinical support.",
        topics: ["Fundamentals of Nursing", "Medical-Surgical Nursing", "Community Health", "Pediatrics", "Critical Care"],
        careers: ["Staff Nurse", "Nurse Practitioner", "Clinical Instructor", "Nurse Manager"],
        degrees: ["B.Sc. Nursing", "GNM", "M.Sc. Nursing"],
      },
      pharmacy: {
        name: "Pharmacy",
        wiki: "Pharmacy",
        blurb: "The preparation, dispensing, and safe use of medicines.",
        topics: ["Pharmaceutics", "Pharmacology", "Medicinal Chemistry", "Pharmacognosy", "Pharmacy Practice"],
        careers: ["Pharmacist", "Clinical Research Associate", "Drug Analyst", "Medical Writer"],
        degrees: ["B.Pharm", "Pharm.D", "M.Pharm"],
      },
    },
  },
  management: {
    name: "Management",
    fields: {
      marketing: {
        name: "Marketing",
        wiki: "Marketing",
        blurb: "Creating, communicating, and delivering value to customers.",
        topics: ["Consumer Behaviour", "Brand Management", "Digital Marketing", "Market Research", "Sales Management"],
        careers: ["Marketing Manager", "Brand Strategist", "SEO Specialist", "Growth Analyst"],
        degrees: ["BBA Marketing", "MBA Marketing", "PGDM"],
      },
      finance: {
        name: "Finance",
        wiki: "Finance",
        blurb: "Managing money, investments, and financial risk.",
        topics: ["Corporate Finance", "Investments", "Financial Markets", "Risk Management", "Portfolio Theory"],
        careers: ["Financial Analyst", "Investment Banker", "Portfolio Manager", "Risk Analyst"],
        degrees: ["B.Com. Finance", "MBA Finance", "CFA"],
      },
      hr: {
        name: "Human Resource",
        wiki: "Human resource management",
        blurb: "Managing people and culture within organisations.",
        topics: ["Recruitment", "Training & Development", "Compensation", "Industrial Relations", "Organisational Behaviour"],
        careers: ["HR Manager", "Recruiter", "Training Specialist", "HR Analyst"],
        degrees: ["BBA HR", "MBA HR", "PGDM HR"],
      },
    },
  },
  law: {
    name: "Law",
    fields: {
      constitutional: {
        name: "Constitutional Law",
        wiki: "Constitutional law",
        blurb: "The study of a nation's constitution and fundamental rights.",
        topics: ["Fundamental Rights", "Directive Principles", "Judicial Review", "Federalism", "Amendments"],
        careers: ["Advocate", "Judge", "Legal Advisor", "Civil Services"],
        degrees: ["LL.B.", "LL.M.", "BA LL.B."],
      },
      corporate: {
        name: "Corporate Law",
        wiki: "Corporate law",
        blurb: "The legal rules governing businesses and companies.",
        topics: ["Company Law", "Contracts", "Mergers & Acquisitions", "Securities Law", "Compliance"],
        careers: ["Corporate Lawyer", "Legal Consultant", "Compliance Officer", "Company Secretary"],
        degrees: ["LL.B.", "LL.M. Corporate", "Company Secretary (CS)"],
      },
    },
  },
  design: {
    name: "Design & Creative",
    fields: {
      graphic: {
        name: "Graphic Design",
        wiki: "Graphic design",
        blurb: "Visual communication through typography, colour, and imagery.",
        topics: ["Typography", "Colour Theory", "Layout", "Branding", "Illustration"],
        careers: ["Graphic Designer", "Art Director", "Brand Designer", "Illustrator"],
        degrees: ["B.Des.", "BFA", "Diploma in Graphic Design"],
      },
      uiux: {
        name: "UI/UX Design",
        wiki: "User interface design",
        blurb: "Designing intuitive digital products and experiences.",
        topics: ["User Research", "Wireframing", "Interaction Design", "Prototyping", "Usability Testing"],
        careers: ["UI/UX Designer", "Product Designer", "UX Researcher", "Design Lead"],
        degrees: ["B.Des.", "M.Des. Interaction Design", "Certificate in UX"],
      },
    },
  },
};

const studyStreamsEl = document.getElementById("studyStreams");
const studyFieldsEl = document.getElementById("studyFields");
const studyResultEl = document.getElementById("studyResult");
let studyStream = "";
let studyField = "";
let studyLoaded = false;
let studyToken = 0;

function renderStudyStreams() {
  if (!studyStreamsEl) return;
  Object.entries(STUDY_STREAMS).forEach(([key, stream]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "study-pill";
    btn.dataset.stream = key;
    btn.textContent = stream.name;
    btn.addEventListener("click", () => selectStudyStream(key));
    studyStreamsEl.appendChild(btn);
  });
}

function selectStudyStream(key) {
  studyStream = key;
  studyField = "";
  studyStreamsEl.querySelectorAll(".study-pill").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.stream === key);
  });
  renderStudyFields();
  showStudyEmpty("Now pick a field to see study material.");
}

function renderStudyFields() {
  studyFieldsEl.innerHTML = "";
  const stream = STUDY_STREAMS[studyStream];
  if (!stream) return;
  Object.entries(stream.fields).forEach(([key, field]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "study-pill";
    btn.dataset.field = key;
    btn.textContent = field.name;
    btn.addEventListener("click", () => selectStudyField(key));
    studyFieldsEl.appendChild(btn);
  });
}

function selectStudyField(key) {
  studyField = key;
  studyFieldsEl.querySelectorAll(".study-pill").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.field === key);
  });
  loadStudy(key);
}

function showStudyEmpty(message) {
  studyResultEl.innerHTML = "";
  const p = document.createElement("p");
  p.className = "study-empty";
  p.textContent = message;
  studyResultEl.appendChild(p);
}

async function loadStudy(key) {
  const stream = STUDY_STREAMS[studyStream];
  const field = stream && stream.fields[key];
  if (!field) return;
  const token = ++studyToken;
  showStudyEmpty(`Loading ${field.name} material…`);
  logActivity("study", "view", {
    refId: `${studyStream}:${key}`,
    title: `${stream.name} · ${field.name}`,
  });
  let data = { summary: null, books: [] };
  try {
    const res = await apiFetch(`/api/study?topic=${encodeURIComponent(field.wiki)}`);
    if (res.ok) data = await res.json();
  } catch (err) {
    // Keep curated content if the live fetch fails.
  }
  if (token !== studyToken) return;
  renderStudyField(stream, field, data);
}

function studySection(title, values, chipClass) {
  const wrap = document.createElement("div");
  wrap.className = "study-block";
  const heading = document.createElement("h4");
  heading.textContent = title;
  wrap.appendChild(heading);
  const list = document.createElement("div");
  list.className = "study-chips";
  values.forEach((value) => {
    const chip = document.createElement("span");
    chip.className = `study-chip ${chipClass}`;
    chip.textContent = value;
    list.appendChild(chip);
  });
  wrap.appendChild(list);
  return wrap;
}

function studyBookCard(book) {
  const link = document.createElement("a");
  link.className = "study-book";
  link.href = book.url || "#";
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const cover = document.createElement("div");
  cover.className = "study-book-cover";
  if (book.cover) {
    const img = document.createElement("img");
    img.src = book.cover;
    img.alt = book.title;
    img.loading = "lazy";
    cover.appendChild(img);
  } else {
    cover.textContent = (book.title || "?").charAt(0).toUpperCase();
  }
  const title = document.createElement("span");
  title.className = "study-book-title";
  title.textContent = book.title;
  const meta = document.createElement("span");
  meta.className = "study-book-meta";
  meta.textContent = [book.author, book.year].filter(Boolean).join(" · ");
  link.append(cover, title, meta);
  return link;
}

function renderStudyField(stream, field, data) {
  studyResultEl.innerHTML = "";
  const panel = document.createElement("article");
  panel.className = "study-panel";

  const head = document.createElement("div");
  head.className = "study-panel-head";
  const tag = document.createElement("span");
  tag.className = "study-tag";
  tag.textContent = stream.name;
  const title = document.createElement("h3");
  title.textContent = field.name;
  const blurb = document.createElement("p");
  blurb.className = "study-blurb";
  blurb.textContent = field.blurb;
  head.append(tag, title, blurb);
  panel.appendChild(head);

  const about = document.createElement("p");
  about.className = "study-about";
  about.textContent = (data.summary && data.summary.extract) || field.blurb;
  panel.appendChild(about);

  if (data.summary && data.summary.url) {
    const link = document.createElement("a");
    link.className = "study-link";
    link.href = data.summary.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Read more on Wikipedia →";
    panel.appendChild(link);
  }

  panel.appendChild(studySection("Key topics", field.topics, "study-topic"));
  panel.appendChild(studySection("Career paths", field.careers, "study-career"));
  panel.appendChild(studySection("Degree options", field.degrees, "study-degree"));

  if (data.books && data.books.length) {
    const wrap = document.createElement("div");
    wrap.className = "study-block";
    const heading = document.createElement("h4");
    heading.textContent = "Suggested books";
    wrap.appendChild(heading);
    const grid = document.createElement("div");
    grid.className = "study-books";
    data.books.forEach((book) => grid.appendChild(studyBookCard(book)));
    wrap.appendChild(grid);
    panel.appendChild(wrap);
  }

  studyResultEl.appendChild(panel);
}

function initStudy() {
  if (studyLoaded || !studyStreamsEl) return;
  studyLoaded = true;
  renderStudyStreams();
  selectStudyStream(Object.keys(STUDY_STREAMS)[0]);
}

/* ---------- Init ---------- */
async function initAuth() {
  if (getToken()) {
    try {
      const data = await api("/api/auth/me");
      if (data.user) {
        profileUser = data.user;
        writeStore(PROFILE_KEY, profileUser);
      }
    } catch (err) {
      if (err.status === 401 || err.status === 503) {
        setToken("");
        profileUser = null;
        writeStore(PROFILE_KEY, null);
      }
    }
  }
  renderProfile();
  await loadHistory();
  await loadBookmarks(true);
}

initAuth();
routeFromHash();
