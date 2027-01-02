/**
 * Shared request handling for POST /api/translate.
 * Used by both the Vercel function (api/translate.js) and the local
 * dev server (server.mjs), so behaviour is identical everywhere.
 *
 * Request:  { "text": "...", "target_language": "am", "engine": "gemini",
 *             "source_language": "en" }   (source only used by MyMemory)
 * Response: { "translated_text": "..." }        (plain text only)
 *           { "error": "..." }                  (on failure)
 *
 * The browser only ever talks to this endpoint. Provider API keys stay
 * in server environment variables and are never sent to the browser.
 */

import { translate as defaultTranslate } from "./translation.mjs";

const MAX_CHARS = 200_000;

export async function handleTranslate(body, headers = {}, translateFn = defaultTranslate) {
  // Optional protection: if TRANSLATE_ACCESS_CODE is set on the server,
  // callers must send it. Recommended for a public website, so strangers
  // cannot spend the owner's free daily limits or provider budget.
  const accessCode = (process.env.TRANSLATE_ACCESS_CODE || "").trim();
  if (accessCode && headers["x-access-code"] !== accessCode) {
    return { status: 401, json: { error: "Access code required." } };
  }

  const text = typeof body?.text === "string" ? body.text : "";
  const targetLanguage =
    typeof body?.target_language === "string" ? body.target_language.trim() : "";
  // Missing/invalid engine is handled inside translate(): defaults to
  // Microsoft. "auto" picks Gemini -> Microsoft -> Google -> Amazon,
  // falling back to keyless MyMemory when nothing is configured.
  const engine = typeof body?.engine === "string" ? body.engine : undefined;
  const sourceLanguage =
    typeof body?.source_language === "string" && body.source_language.trim()
      ? body.source_language.trim()
      : "en";

  if (!text.trim()) {
    return { status: 400, json: { error: "Paste some text first." } };
  }
  if (text.length > MAX_CHARS) {
    return {
      status: 413,
      json: { error: `Text is too long. Maximum ${MAX_CHARS.toLocaleString()} characters.` },
    };
  }
  if (!targetLanguage) {
    return { status: 400, json: { error: "Choose a target language." } };
  }

  // Visitor's own API keys (BYOK): used for this request only, never
  // stored or logged. Custom base URLs must be public https.
  const userKeys = [];
  if (Array.isArray(body?.api_keys)) {
    for (const entry of body.api_keys.slice(0, 20)) {
      if (!entry || typeof entry.provider !== "string" || typeof entry.key !== "string") continue;
      const key = entry.key.trim();
      if (!key || key.length > 500) continue;
      const baseUrl = typeof entry.base_url === "string" ? entry.base_url.trim() : "";
      if (baseUrl) {
        let parsed;
        try { parsed = new URL(baseUrl); } catch { continue; }
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol !== "https:" || host === "localhost" ||
            /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.endsWith(".local")) continue;
      }
      userKeys.push({
        provider: entry.provider.trim().toLowerCase().slice(0, 40),
        key,
        model: typeof entry.model === "string" ? entry.model.trim().slice(0, 120) : "",
        base_url: baseUrl.slice(0, 300),
        label: typeof entry.label === "string" ? entry.label.trim().slice(0, 60) : "",
      });
    }
  }

  try {
    const instructions = typeof body?.instructions === "string"
      ? body.instructions.slice(0, 4000) : "";
    const translatedText = await translateFn(text, targetLanguage, engine, sourceLanguage, {
      userKeys,
      fallbackToSite: body?.fallback_to_site !== false,
      instructions,
      revise: body?.revise === true,
    });
    return { status: 200, json: { translated_text: translatedText } };
  } catch (err) {
    const message = err?.message || "Translation failed.";
    const notConfigured = message.includes("is not configured");
    return { status: notConfigured ? 503 : 502, json: { error: message } };
  }
}
