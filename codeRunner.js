"use strict";

/**
 * Reusable sandboxed code runner.
 *
 * Executes a snippet of code in a throwaway temp directory, captures stdout /
 * stderr, enforces a hard timeout and an output cap, then deletes the temp
 * directory. Language support is driven by the runtimes installed on the host:
 * a language whose interpreter/compiler is missing simply reports that fact.
 *
 * SECURITY: this executes arbitrary user-supplied code with the privileges of
 * the Node process. It is intended for a local, single-user learning app on
 * localhost. Do not expose it to the public internet without adding OS-level
 * sandboxing (containers, seccomp, an unprivileged user, network isolation).
 *
 * Dependencies: none (built-in child_process/os/fs only).
 */

const os = require("os");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const MAX_OUTPUT_BYTES = 200 * 1024; // 200 KB cap per stream
const DEFAULT_TIMEOUT_MS = 6000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 20000;

const WIN = process.platform === "win32";
const BIN_NAME = WIN ? "prog.exe" : "prog";
const BIN_PATH = WIN ? "prog.exe" : "./prog";

/**
 * Language specs.
 *   file         default file name written to the temp dir
 *   fileName(c)  optional dynamic file name (used for Java class names)
 *   label        human label shown in results
 *   steps        ordered list of exec steps: { candidates, args, kind }
 *   unsupported  true when the language has no console runtime in this app
 *   message      explanation for unsupported languages
 */
const SPECS = {
  javascript: {
    label: "JavaScript",
    file: "main.js",
    steps: [{ candidates: ["node"], args: ["main.js"] }],
  },
  typescript: {
    label: "TypeScript",
    file: "main.ts",
    steps: [{ candidates: ["tsx", "ts-node"], args: ["main.ts"] }],
    message:
      "No TypeScript runner found on this server (install tsx or ts-node to enable).",
  },
  python: {
    label: "Python",
    file: "main.py",
    steps: [{ candidates: ["python", "python3", "py"], args: ["main.py"] }],
  },
  bash: {
    label: "Bash",
    file: "main.sh",
    steps: [{ candidates: ["bash", "sh"], args: ["main.sh"] }],
  },
  perl: {
    label: "Perl",
    file: "main.pl",
    steps: [{ candidates: ["perl"], args: ["main.pl"] }],
  },
  ruby: {
    label: "Ruby",
    file: "main.rb",
    steps: [{ candidates: ["ruby"], args: ["main.rb"] }],
  },
  php: {
    label: "PHP",
    file: "main.php",
    steps: [{ candidates: ["php"], args: ["main.php"] }],
  },
  lua: {
    label: "Lua",
    file: "main.lua",
    steps: [{ candidates: ["lua"], args: ["main.lua"] }],
  },
  r: {
    label: "R",
    file: "main.R",
    steps: [{ candidates: ["Rscript"], args: ["main.R"] }],
  },
  go: {
    label: "Go",
    file: "main.go",
    steps: [{ candidates: ["go"], args: ["run", "main.go"] }],
  },
  rust: {
    label: "Rust",
    file: "main.rs",
    steps: [
      { candidates: ["rustc"], args: ["main.rs", "-o", BIN_NAME], kind: "compile" },
      { candidates: [BIN_PATH], args: [], kind: "run" },
    ],
  },
  c: {
    label: "C",
    file: "main.c",
    steps: [
      { candidates: ["gcc", "clang", "cc"], args: ["main.c", "-o", BIN_NAME], kind: "compile" },
      { candidates: [BIN_PATH], args: [], kind: "run" },
    ],
  },
  cpp: {
    label: "C++",
    file: "main.cpp",
    steps: [
      { candidates: ["g++", "clang++"], args: ["main.cpp", "-o", BIN_NAME], kind: "compile" },
      { candidates: [BIN_PATH], args: [], kind: "run" },
    ],
  },
  java: {
    label: "Java",
    file: "Main.java",
    fileName(code) {
      const m = String(code).match(/public\s+class\s+([A-Za-z_$][\w$]*)/);
      return `${m ? m[1] : "Main"}.java`;
    },
    buildSteps(file) {
      const cls = file.replace(/\.java$/, "");
      return [
        { candidates: ["javac"], args: [file], kind: "compile" },
        { candidates: ["java"], args: [cls], kind: "run" },
      ];
    },
  },
  csharp: {
    label: "C#",
    unsupported: true,
    message: "Single-file C# execution isn't supported here yet.",
  },
  swift: { label: "Swift", unsupported: true, message: "Swift isn't runnable in the console." },
  kotlin: { label: "Kotlin", unsupported: true, message: "Kotlin isn't runnable in the console." },
  scala: { label: "Scala", unsupported: true, message: "Scala isn't runnable in the console." },
  dart: { label: "Dart", unsupported: true, message: "Dart isn't runnable in the console." },
  matlab: { label: "MATLAB", unsupported: true, message: "MATLAB isn't runnable in the console." },
  haskell: { label: "Haskell", unsupported: true, message: "Haskell isn't runnable in the console." },
  elixir: { label: "Elixir", unsupported: true, message: "Elixir isn't runnable in the console." },
  objectivec: { label: "Objective-C", unsupported: true, message: "Objective-C isn't runnable in the console." },
  sql: { label: "SQL", unsupported: true, message: "SQL needs a database engine, so it can't run in the console." },
  html: { label: "HTML", unsupported: true, message: "HTML is markup, not a program - it can't produce console output." },
  css: { label: "CSS", unsupported: true, message: "CSS is styling, not a program - it can't produce console output." },
};

/** Best-effort language detection when the user left the selector on "auto". */
function detectLanguage(code) {
  const c = String(code || "");
  if (/public\s+class\s+\w+|System\.out\.print|import java\./.test(c)) return "java";
  if (/#\s*include\s*<|int\s+main\s*\(|printf\s*\(|scanf\s*\(/.test(c)) {
    return /#include\s*<vector>|std::|cout|template\s*</.test(c) ? "cpp" : "c";
  }
  if (/^\s*#!.*\b(bash|sh)\b/m.test(c)) return "bash";
  if (/\bdef\s+\w+\s*\(.*\)\s*:|print\s*\(|import\s+math\b/.test(c) && !/console\.log/.test(c)) {
    return "python";
  }
  if (/package\s+main\b|func\s+main\s*\(/.test(c)) return "go";
  if (/fn\s+main\s*\(|use\s+std::/.test(c)) return "rust";
  if (/console\.log|=>|const\s+\w+|let\s+\w+|function\s+\w+|require\(/.test(c)) return "javascript";
  return "javascript";
}

function resolveLanguage(language, code) {
  const key = String(language || "auto").toLowerCase().trim();
  if (key === "auto" || !SPECS[key]) return detectLanguage(code);
  return key;
}

function clampTimeout(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(n)));
}

/** Try each candidate executable until one exists (ENOENT). */
function runStep(step, cwd, timeoutMs, stdin) {
  return new Promise((resolve) => {
    let i = 0;
    const attempt = () => {
      if (i >= step.candidates.length) {
        resolve({ ok: false, missing: true });
        return;
      }
      const cmd = step.candidates[i++];
      const child = execFile(
        cmd,
        step.args || [],
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
          killSignal: "SIGKILL",
        },
        (error, stdout, stderr) => {
          if (error && error.code === "ENOENT") {
            attempt();
            return;
          }
          const overBuffer =
            error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          resolve({
            ok: !error,
            missing: false,
            timedOut: !!(error && error.killed) || !!(error && error.signal),
            overBuffer,
            exitCode:
              error && typeof error.code === "number" ? error.code : error ? 1 : 0,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
            message: error ? error.message : "",
          });
        }
      );
      if (stdin) child.stdin.write(String(stdin));
      child.stdin.end();
    };
    attempt();
  });
}

function stepsFor(spec, file) {
  return typeof spec.buildSteps === "function" ? spec.buildSteps(file) : spec.steps;
}

/**
 * Run a snippet of code.
 *
 * @param {object} opts
 * @param {string} [opts.language]  Language key or "auto" (default).
 * @param {string} opts.code        Source code to run.
 * @param {string} [opts.stdin]     Data piped to the program's stdin.
 * @param {number} [opts.timeoutMs] Per-step timeout (clamped 0.5s-20s).
 * @returns {Promise<object>} result with ok, stdout, stderr, exitCode, ...
 */
async function run({ language, code, stdin, timeoutMs } = {}) {
  const src = String(code == null ? "" : code);
  if (!src.trim()) {
    return { ok: false, error: "No code provided", language: language || "auto" };
  }
  if (src.length > 100000) {
    return { ok: false, error: "Code is too large (max 100000 characters)", language: language || "auto" };
  }

  const lang = resolveLanguage(language, src);
  const spec = SPECS[lang];
  if (!spec) {
    return { ok: false, language: lang, error: `Running ${lang} isn't supported here.` };
  }
  if (spec.unsupported) {
    return { ok: false, language: lang, label: spec.label, error: spec.message || `${spec.label} isn't runnable.` };
  }

  const timeout = clampTimeout(timeoutMs);
  const file = typeof spec.fileName === "function" ? spec.fileName(src) : spec.file;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aivora-run-"));
  const started = Date.now();

  try {
    fs.writeFileSync(path.join(dir, file), src, "utf8");

    let last = null;
    const seq = stepsFor(spec, file);
    for (let i = 0; i < seq.length; i += 1) {
      const step = seq[i];
      const isLast = i === seq.length - 1;
      const res = await runStep(step, dir, timeout, isLast ? stdin : "");

      if (res.missing) {
        return {
          ok: false,
          language: lang,
          label: spec.label,
          error:
            spec.message ||
            `The ${spec.label} runtime isn't installed on this server.`,
        };
      }
      if (res.overBuffer) {
        return {
          ok: false,
          language: lang,
          label: spec.label,
          stage: step.kind || "run",
          error: "Output too large (limit 200 KB).",
          stdout: res.stdout,
          stderr: res.stderr,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          language: lang,
          label: spec.label,
          stage: step.kind || "run",
          exitCode: res.exitCode,
          timedOut: !!res.timedOut,
          stdout: res.stdout,
          stderr: res.stderr || (res.timedOut ? "Stopped: time limit reached" : ""),
        };
      }
      last = res;
    }

    return {
      ok: true,
      language: lang,
      label: spec.label,
      file,
      stdout: last ? last.stdout : "",
      stderr: last ? last.stderr : "",
      exitCode: last ? last.exitCode : 0,
      timedOut: false,
      durationMs: Date.now() - started,
    };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}

/** Languages that can actually execute code (for UI hints / diagnostics). */
function runnableLanguages() {
  return Object.keys(SPECS).filter((k) => !SPECS[k].unsupported);
}

module.exports = { run, runnableLanguages, detectLanguage, SPECS, MAX_OUTPUT_BYTES };
