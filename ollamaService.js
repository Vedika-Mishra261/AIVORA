"use strict";

/**
 * Reusable Ollama service.
 *
 * One shared client for the local Ollama chat API. Every AI section in the
 * app (Console, Model pages, Analyst/CSV analysis, Comparison/Best answers)
 * talks to Ollama through this module, so the endpoint, model and timeout live
 * in exactly one place and system prompts are sent using Ollama's native
 * "system" role instead of being folded into the user message.
 *
 * Configuration (see .env):
 *   OLLAMA_API_URL     default http://localhost:11434/api/chat
 *   OLLAMA_MODEL       default llama3.2:1b
 *   OLLAMA_TIMEOUT_MS  default 120000
 *
 * Dependency-free: uses the built-in fetch (Node 18+).
 */

const API_URL =
  process.env.OLLAMA_API_URL || "http://localhost:11434/api/chat";
const MODEL = process.env.OLLAMA_MODEL || "llama3.2:1b";
const TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS || 120000);
const PROVIDER = "ollama";

class OllamaError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.name = "OllamaError";
    this.status = status || 502;
    this.detail = detail;
  }
}

/**
 * Build the message array sent to Ollama.
 * A system prompt (when present) becomes a native { role: "system" } message
 * and the user content a { role: "user" } message. Pass `messages` for
 * multi-turn conversations instead of `prompt`.
 */
function buildMessages({ system, prompt, messages } = {}) {
  const out = [];
  if (system && String(system).trim()) {
    out.push({ role: "system", content: String(system).trim() });
  }
  if (Array.isArray(messages) && messages.length) {
    for (const m of messages) {
      if (m && m.content != null && String(m.content).trim()) {
        out.push({ role: m.role || "user", content: String(m.content) });
      }
    }
    return out;
  }
  out.push({ role: "user", content: String(prompt == null ? "" : prompt) });
  return out;
}

/**
 * Send a chat request to Ollama.
 *
 * @param {object}   [opts]
 * @param {string}   [opts.system]       System prompt (sent as the system role).
 * @param {string}   [opts.prompt]       Single user message.
 * @param {object[]} [opts.messages]     Full message list (overrides prompt).
 * @param {string}   [opts.model]        Model override (default llama3.2:1b).
 * @param {number}   [opts.temperature]  Sampling temperature (default 0.7).
 * @param {object}   [opts.options]      Extra Ollama options.
 * @param {number}   [opts.timeoutMs]    Request timeout override.
 * @param {AbortSignal} [opts.signal]    Caller cancellation signal.
 * @returns {Promise<{reply:string, provider:string, model:string, latencyMs:number}>}
 * @throws {OllamaError} when Ollama is unreachable or returns an empty answer.
 */
async function chat({
  system,
  prompt,
  messages,
  model,
  temperature,
  options,
  timeoutMs,
  signal,
} = {}) {
  const built = buildMessages({ system, prompt, messages });
  const hasUser = built.some(
    (m) => m.role !== "system" && String(m.content).trim()
  );
  if (!hasUser) {
    throw new OllamaError("No user prompt provided", 400);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || TIMEOUT_MS);
  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }

  const started = Date.now();
  try {
    const upstream = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: model || MODEL,
        messages: built,
        stream: false,
        options: { temperature: temperature == null ? 0.7 : temperature, ...(options || {}) },
      }),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      throw new OllamaError("Ollama request failed", upstream.status, detail);
    }

    const data = await upstream.json();
    const reply = (data.message && data.message.content
      ? data.message.content
      : ""
    ).trim();
    if (!reply) {
      throw new OllamaError("Ollama returned an empty response", 502);
    }

    return {
      reply,
      provider: PROVIDER,
      model: data.model || model || MODEL,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof OllamaError) throw err;
    const aborted = err && err.name === "AbortError";
    throw new OllamaError(
      aborted ? "Ollama request timed out" : "Ollama is unreachable",
      504,
      err && err.message
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

/** Quick reachability check for the running Ollama server. */
async function health(timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const tagsUrl = API_URL.replace(/\/api\/chat\/?$/, "") + "/api/tags";
  try {
    const res = await fetch(tagsUrl, { signal: controller.signal });
    return { ok: res.ok, model: MODEL, url: API_URL };
  } catch {
    return { ok: false, model: MODEL, url: API_URL };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  chat,
  health,
  buildMessages,
  OllamaError,
  API_URL,
  MODEL,
  TIMEOUT_MS,
};
