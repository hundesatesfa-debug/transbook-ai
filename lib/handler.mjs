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

  try {
    const translatedText = await translateFn(text, targetLanguage, engine, sourceLanguage);
    return { status: 200, json: { translated_text: translatedText } };
  } catch (err) {
    const message = err?.message || "Translation failed.";
    const notConfigured = message.includes("is not configured");
    return { status: notConfigured ? 503 : 502, json: { error: message } };
  }
}
