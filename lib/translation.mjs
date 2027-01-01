/**
 * Translation module (API switching enabled) — JavaScript / Node version.
 *
 * Black-box contract for the rest of the system:
 *
 *   import { translate } from "./translation.mjs";
 *   const translatedText = await translate(text, targetLanguage, engine);
 *
 * - text:           raw extracted text (plain string, no formatting)
 * - targetLanguage: ISO language code, e.g. "en", "fr", "am"
 * - engine:         "gemini" | "mymemory" | "microsoft" | "amazon"
 *                   | "google" | "auto"
 *                   Missing or invalid engine defaults to Microsoft Translator.
 * - sourceLanguage: optional ISO code (default "en"). Only MyMemory needs
 *                   it; every other engine auto-detects the source.
 *
 * Returns translated plain text only. No formatting, templates or PDF work
 * happens here; translation runs BEFORE formatting/template beautification.
 *
 * No-card engines (for owners without a payment card):
 *   Gemini:   Google AI Studio free tier. Free key, no card, from
 *             https://aistudio.google.com (Get API key).
 *   MyMemory: free, no key and no account at all (small daily limit).
 * Microsoft, Amazon and Google Cloud all require a card even for their
 * free tiers; they stay available for later.
 *
 * Credentials come from environment variables only, never hard-coded, and
 * this module must run server-side (never ship these keys to a browser):
 *
 *   Gemini:     GEMINI_API_KEY (or GOOGLE_AI_STUDIO_API_KEY)
 *               GEMINI_MODEL   (optional, default "gemini-2.5-flash-lite")
 *   MyMemory:   MYMEMORY_EMAIL (optional; raises the free daily limit)
 *   Microsoft:  MICROSOFT_TRANSLATOR_KEY
 *               MICROSOFT_TRANSLATOR_REGION    (optional, e.g. "eastus")
 *               MICROSOFT_TRANSLATOR_ENDPOINT  (optional override)
 *   Amazon:     AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 *               AWS_SESSION_TOKEN              (optional)
 *               AWS_REGION / AWS_DEFAULT_REGION (default "us-east-1")
 *   Google:     GOOGLE_TRANSLATE_API_KEY
 *               (or GOOGLE_CLOUD_TRANSLATION_API_KEY)
 *
 * No third-party dependencies (Node 18+ global fetch + node:crypto).
 */

import { createHash, createHmac } from "node:crypto";

export class TranslationError extends Error {}

// Per-request chunk sizes, safely under each provider's limit:
// Microsoft 50,000 characters, Amazon 10,000 bytes, Google modest payloads,
// Gemini ~8,000 characters per book part, MyMemory 500 bytes per lookup
// (so 450 bytes, measured in UTF-8 bytes for multibyte scripts).
const LIMITS = {
  gemini: { limit: 8_000, unit: "chars" },
  mymemory: { limit: 450, unit: "bytes" },
  microsoft: { limit: 10_000, unit: "chars" },
  amazon: { limit: 9_000, unit: "bytes" },
  google: { limit: 10_000, unit: "chars" },
};

// Language names for the Gemini prompt (it translates better to a named
// language than to a bare ISO code). Unknown codes pass through as-is.
const LANGUAGE_NAMES = {
  am: "Amharic", om: "Afan Oromo", ti: "Tigrinya",
  en: "English", ar: "Arabic", fr: "French", es: "Spanish",
  pt: "Portuguese", de: "German", it: "Italian", nl: "Dutch",
  ru: "Russian", uk: "Ukrainian", tr: "Turkish", fa: "Persian",
  ur: "Urdu", hi: "Hindi", bn: "Bengali", sw: "Swahili",
  so: "Somali", zh: "Chinese (Simplified)",
  "zh-CN": "Chinese (Simplified)", "zh-Hans": "Chinese (Simplified)",
  "zh-TW": "Chinese (Traditional)", "zh-Hant": "Chinese (Traditional)",
  ja: "Japanese", ko: "Korean", he: "Hebrew", iw: "Hebrew",
  fil: "Filipino", tl: "Filipino", nb: "Norwegian",
  no: "Norwegian", id: "Indonesian", vi: "Vietnamese",
  th: "Thai", pl: "Polish", sv: "Swedish", ha: "Hausa",
  yo: "Yoruba", ig: "Igbo", zu: "Zulu", xh: "Xhosa",
  af: "Afrikaans", ku: "Kurdish", ps: "Pashto", ne: "Nepali",
  si: "Sinhala", ta: "Tamil", te: "Telugu", ml: "Malayalam",
  mr: "Marathi", gu: "Gujarati", pa: "Punjabi", my: "Burmese",
  km: "Khmer", lo: "Lao", ka: "Georgian", hy: "Armenian",
  az: "Azerbaijani", kk: "Kazakh", uz: "Uzbek", mn: "Mongolian",
};

/**
 * "Auto": first configured engine, free/no-card first — Gemini (free
 * AI Studio key), then Microsoft, Google, Amazon (skipping Amazon for
 * languages it does not support). If nothing at all is configured, fall
 * back to MyMemory so translation still works with zero setup.
 */
function autoEngine(targetLanguage) {
  const target = String(targetLanguage).trim().toLowerCase().split("-")[0];
  const configured = {
    gemini: Boolean(
      (process.env.GEMINI_API_KEY ||
        process.env.GOOGLE_AI_STUDIO_API_KEY || "").trim(),
    ),
    microsoft: Boolean((process.env.MICROSOFT_TRANSLATOR_KEY || "").trim()),
    google: Boolean(
      (process.env.GOOGLE_TRANSLATE_API_KEY ||
        process.env.GOOGLE_CLOUD_TRANSLATION_API_KEY || "").trim(),
    ),
    amazon: Boolean(
      (process.env.AWS_ACCESS_KEY_ID || "").trim() &&
        (process.env.AWS_SECRET_ACCESS_KEY || "").trim(),
    ),
  };
  for (const candidate of ["gemini", "microsoft", "google", "amazon"]) {
    if (candidate === "amazon" && ["om", "ti"].includes(target)) continue;
    if (configured[candidate]) return candidate;
  }
  return "mymemory";
}

/**
 * The only function the rest of the system calls.
 * sourceLanguage is optional and only used by MyMemory (the other engines
 * auto-detect); existing three-argument calls keep working.
 */
export async function translate(text, targetLanguage, engine, sourceLanguage = "en") {
  if (text == null) throw new Error("text is required");
  text = String(text);
  if (!text.trim()) return text;
  if (!targetLanguage || !String(targetLanguage).trim()) {
    throw new Error("target_language is required, e.g. 'en', 'fr', 'am'");
  }

  let selected = engine ? String(engine).trim().toLowerCase() : "";
  if (selected === "auto") selected = autoEngine(targetLanguage);
  if (!(selected in LIMITS)) selected = "microsoft"; // spec default

  const target = languageCode(String(targetLanguage).trim(), selected);
  const source = languageCode(String(sourceLanguage || "en").trim() || "en", selected);
  // Translating a language into itself needs no API call (and MyMemory
  // rejects same-language pairs).
  if (selected === "mymemory" && source.split("-")[0] === target.split("-")[0]) {
    return text;
  }
  const { limit, unit } = LIMITS[selected];
  const caller = {
    gemini: translateGemini,
    mymemory: translateMyMemory,
    microsoft: translateMicrosoft,
    amazon: translateAmazon,
    google: translateGoogle,
  }[selected];

  let out = "";
  for (const [chunk, separator] of chunks(text, limit, unit)) {
    out += (chunk.trim() ? await caller(chunk, target, source) : chunk) + separator;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Engine adapters (private; replaceable without touching callers)
// ---------------------------------------------------------------------------

/**
 * Gemini (Google AI Studio) — free tier, no payment card needed.
 * A general AI model, so the prompt pins it to translation-only output:
 * same paragraph breaks and structure, no explanations, no markdown.
 */
async function translateGemini(chunk, target, source) {
  const key = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_AI_STUDIO_API_KEY ||
    ""
  ).trim();
  if (!key) {
    throw new TranslationError(
      "Gemini is not configured: set GEMINI_API_KEY in the server " +
        "environment. The key is free and needs no card — create one " +
        "at https://aistudio.google.com (Get API key).",
    );
  }
  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash-lite").trim();
  const language = LANGUAGE_NAMES[target] ?? target;
  const prompt =
    `Translate the text between the markers into ${language}.\n` +
    "Rules: return the translated text only — no explanations, no " +
    "notes, no markdown, no code fences, and do not repeat the " +
    "markers. Preserve every paragraph break, line break, heading, " +
    "list and table structure exactly as in the original. Keep names, " +
    "numbers and punctuation faithful. If a word has no translation, " +
    "keep it as it is.\n" +
    "---BEGIN TEXT---\n" +
    `${chunk}\n` +
    "---END TEXT---";
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    `${encodeURIComponent(model)}:generateContent`;
  const data = await postJson(
    url,
    {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 },
    },
    {
      "x-goog-api-key": key,
      "Content-Type": "application/json; charset=UTF-8",
    },
    "Gemini",
    geminiError,
  );
  const block = data?.promptFeedback?.blockReason;
  if (block) {
    throw new TranslationError(
      `Gemini blocked this text (${block}). Try a smaller part, ` +
        "or another engine for this section.",
    );
  }
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) {
    throw new TranslationError(
      `Gemini returned an unexpected response: ${JSON.stringify(data)}`,
    );
  }
  const result = parts.map((part) => part?.text || "").join("");
  if (!result.trim()) {
    const reason = candidate?.finishReason;
    throw new TranslationError(
      "Gemini returned an empty translation" +
        (reason ? ` (finish reason: ${reason})` : "") +
        ". Try again, or use another engine for this part.",
    );
  }
  return stripCodeFences(result).replace(/^\n+|\n+$/g, "");
}

function geminiError(status, detail) {
  if (status === 429) {
    return (
      "Gemini free daily limit reached. Your finished parts are " +
      "saved — resume later today or tomorrow, or switch engine. " +
      `(HTTP 429: ${detail.slice(0, 300)})`
    );
  }
  if ([400, 401, 403].includes(status)) {
    return (
      "Gemini rejected the request — the API key or model name is " +
      "probably wrong. Check GEMINI_API_KEY (free, no card, from " +
      "https://aistudio.google.com) and GEMINI_MODEL. " +
      `(HTTP ${status}: ${detail.slice(0, 300)})`
    );
  }
  return null;
}

function stripCodeFences(text) {
  const stripped = text.trim();
  if (!stripped.startsWith("```")) return text;
  const lines = stripped.split("\n").slice(1);
  if (lines.length && lines[lines.length - 1].trim().startsWith("```")) {
    lines.pop();
  }
  return lines.join("\n");
}

/**
 * MyMemory — free, no key, no account. Small daily limit; setting
 * MYMEMORY_EMAIL raises it. Needs an explicit source language.
 */
async function translateMyMemory(chunk, target, source = "en") {
  const params = new URLSearchParams({
    q: chunk,
    langpair: `${source || "en"}|${target}`,
  });
  const email = (process.env.MYMEMORY_EMAIL || "").trim();
  if (email) params.set("de", email);
  const data = await getJson(
    `https://api.mymemory.translated.net/get?${params}`,
    "MyMemory",
    myMemoryError,
  );
  const result = data?.responseData?.translatedText;
  if (typeof result !== "string") {
    throw new TranslationError(
      `MyMemory returned an unexpected response: ${JSON.stringify(data)}`,
    );
  }
  const status = String(data.responseStatus ?? "200");
  const details = String(data.responseDetails || "");
  const upper = `${result} ${details}`.toUpperCase();
  // MyMemory reports quota problems inside an HTTP 200 body.
  if (
    data.quotaFinished ||
    ["403", "429"].includes(status) ||
    upper.includes("USED ALL AVAILABLE FREE TRANSLATIONS") ||
    upper.includes("QUERY LENGTH LIMIT")
  ) {
    throw new TranslationError(
      "MyMemory free daily limit reached. Your finished parts are " +
        "saved — resume tomorrow, set MYMEMORY_EMAIL on the server " +
        "for a higher limit, or switch to Gemini (free, no card).",
    );
  }
  if (status !== "200") {
    throw new TranslationError(
      `MyMemory request failed (status ${status}): ${(details || result).slice(0, 300)}`,
    );
  }
  return unescapeHtml(result);
}

function myMemoryError(status, detail) {
  // MyMemory also signals an exhausted free quota with HTTP 403/429
  // (common on shared IPs) instead of a 200 body.
  if ([403, 429].includes(status) || detail.toUpperCase().includes("USED ALL AVAILABLE FREE")) {
    return (
      "MyMemory free daily limit reached. Your finished parts are " +
      "saved — resume tomorrow, set MYMEMORY_EMAIL on the server " +
      "for a higher limit, or switch to Gemini (free, no card)."
    );
  }
  return null;
}

async function translateMicrosoft(chunk, target, source) {
  const key = requireEnv("MICROSOFT_TRANSLATOR_KEY", "Microsoft Translator");
  const endpoint = (
    process.env.MICROSOFT_TRANSLATOR_ENDPOINT ||
    "https://api.cognitive.microsofttranslator.com"
  ).replace(/\/$/, "");
  const url =
    `${endpoint}/translate?api-version=3.0` +
    `&to=${encodeURIComponent(target)}&textType=plain`;
  const headers = {
    "Ocp-Apim-Subscription-Key": key,
    "Content-Type": "application/json; charset=UTF-8",
  };
  const region = (process.env.MICROSOFT_TRANSLATOR_REGION || "").trim();
  if (region) headers["Ocp-Apim-Subscription-Region"] = region;

  const data = await postJson(url, [{ Text: chunk }], headers, "Microsoft Translator");
  const result = data?.[0]?.translations?.[0]?.text;
  if (typeof result !== "string") {
    throw new TranslationError(
      `Microsoft Translator returned an unexpected response: ${JSON.stringify(data)}`,
    );
  }
  return result;
}

async function translateGoogle(chunk, target, source) {
  const key = (
    process.env.GOOGLE_TRANSLATE_API_KEY ||
    process.env.GOOGLE_CLOUD_TRANSLATION_API_KEY ||
    ""
  ).trim();
  if (!key) {
    throw new TranslationError(
      "Google Cloud Translation is not configured: " +
        "set GOOGLE_TRANSLATE_API_KEY in the server environment.",
    );
  }
  const url =
    "https://translation.googleapis.com/language/translate/v2?key=" +
    encodeURIComponent(key);
  // format "text" = plain text in, plain text out; source auto-detected.
  const data = await postJson(
    url,
    { q: chunk, target, format: "text" },
    { "Content-Type": "application/json; charset=UTF-8" },
    "Google Cloud Translation",
  );
  const result = data?.data?.translations?.[0]?.translatedText;
  if (typeof result !== "string") {
    throw new TranslationError(
      `Google Cloud Translation returned an unexpected response: ${JSON.stringify(data)}`,
    );
  }
  return unescapeHtml(result);
}

async function translateAmazon(chunk, target, source) {
  const accessKey = requireEnv("AWS_ACCESS_KEY_ID", "Amazon Translate");
  const secretKey = requireEnv("AWS_SECRET_ACCESS_KEY", "Amazon Translate");
  const sessionToken = (process.env.AWS_SESSION_TOKEN || "").trim();
  const region = (
    process.env.AWS_REGION ||
    process.env.AWS_DEFAULT_REGION ||
    "us-east-1"
  ).trim();

  const host = `translate.${region}.amazonaws.com`;
  const body = JSON.stringify({
    Text: chunk,
    SourceLanguageCode: "auto",
    TargetLanguageCode: target,
  });
  const headers = awsSignedHeaders({
    host,
    region,
    service: "translate",
    body,
    accessKey,
    secretKey,
    sessionToken,
    extraHeaders: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": "AWSShineFrontendService_20170701.TranslateText",
    },
  });
  const data = await postBytes(`https://${host}/`, body, headers, "Amazon Translate");
  if (typeof data?.TranslatedText !== "string") {
    throw new TranslationError(
      `Amazon Translate returned an unexpected response: ${JSON.stringify(data)}`,
    );
  }
  return data.TranslatedText;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireEnv(name, engineName) {
  const value = (process.env[name] || "").trim();
  if (!value) {
    throw new TranslationError(
      `${engineName} is not configured: set ${name} in the server environment.`,
    );
  }
  return value;
}

async function postJson(url, payload, headers, engineName, errorMapper) {
  return postBytes(url, JSON.stringify(payload), headers, engineName, errorMapper);
}

async function postBytes(url, body, headers, engineName, errorMapper) {
  return send(url, { method: "POST", headers, body }, engineName, errorMapper);
}

async function getJson(url, engineName, errorMapper) {
  return send(url, { method: "GET" }, engineName, errorMapper);
}

async function send(url, options, engineName, errorMapper) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new TranslationError(`${engineName} request failed: ${err.message}`);
  }
  const raw = await response.text();
  if (!response.ok) {
    const detail = raw.trim();
    const mapped = errorMapper ? errorMapper(response.status, detail) : null;
    throw new TranslationError(
      mapped ||
        `${engineName} request failed (HTTP ${response.status}): ${detail.slice(0, 500)}`,
    );
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new TranslationError(
      `${engineName} returned non-JSON output: ${raw.slice(0, 500)}`,
    );
  }
}

function languageCode(code, engine) {
  const parts = code.replace(/_/g, "-").trim().split("-");
  let normalised;
  if (parts.length === 1) {
    normalised = parts[0].toLowerCase();
  } else if (parts[1].length === 4) {
    normalised =
      parts[0].toLowerCase() +
      "-" +
      parts[1][0].toUpperCase() +
      parts[1].slice(1).toLowerCase() +
      (parts.length > 2
        ? "-" + parts.slice(2).map((p) => p.toUpperCase()).join("-")
        : "");
  } else {
    normalised =
      parts[0].toLowerCase() +
      "-" +
      parts.slice(1).map((p) => p.toUpperCase()).join("-");
  }
  const aliases = {
    gemini: {}, // codes only feed the prompt's language-name lookup
    mymemory: {
      zh: "zh-CN", "zh-Hans": "zh-CN", "zh-SG": "zh-CN",
      "zh-Hant": "zh-TW", "zh-HK": "zh-TW",
      iw: "he", nb: "no", fil: "tl",
    },
    microsoft: {
      zh: "zh-Hans", "zh-CN": "zh-Hans", "zh-SG": "zh-Hans",
      "zh-TW": "zh-Hant", "zh-HK": "zh-Hant", "zh-MO": "zh-Hant",
      "pt-BR": "pt", no: "nb", iw: "he", tl: "fil",
    },
    amazon: {
      "zh-CN": "zh", "zh-Hans": "zh", "zh-SG": "zh",
      "zh-Hant": "zh-TW", "zh-HK": "zh-TW",
      "pt-BR": "pt", fil: "tl", iw: "he", nb: "no",
    },
    google: {
      zh: "zh-CN", "zh-Hans": "zh-CN", "zh-SG": "zh-CN",
      "zh-Hant": "zh-TW", "zh-HK": "zh-TW",
      nb: "no",
    },
  };
  return aliases[engine]?.[normalised] ?? normalised;
}

const encoder = new TextEncoder();
function measure(text, unit) {
  return unit === "bytes" ? encoder.encode(text).length : text.length;
}

/** Yield [chunk, separator]; separators are never sent for translation,
 *  so paragraph breaks and spacing survive exactly. */
function* chunks(text, limit, unit) {
  if (measure(text, unit) <= limit) {
    yield [text, ""];
    return;
  }
  const tokens = text.match(/\S+\s*|\s+/g) || [];
  let current = "";
  const flush = (value) => {
    const core = value.replace(/\s+$/, "");
    return [core, value.slice(core.length)];
  };

  for (const token of tokens) {
    if (measure(token, unit) > limit) {
      if (current) {
        yield flush(current);
        current = "";
      }
      let rest = token;
      while (measure(rest, unit) > limit) {
        const cut = hardCut(rest, limit, unit);
        yield [rest.slice(0, cut), ""];
        rest = rest.slice(cut);
      }
      current = rest;
      continue;
    }
    const candidate = current + token;
    if (current && measure(candidate, unit) > limit) {
      yield flush(current);
      current = token.replace(/^\s+/, "");
    } else {
      current = candidate;
    }
  }
  if (current) yield flush(current);
}

function hardCut(text, limit, unit) {
  if (unit === "chars") return limit;
  // Largest prefix whose UTF-8 encoding fits in `limit` bytes.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, mid), unit) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function unescapeHtml(text) {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** AWS Signature Version 4 signing, no dependencies. */
function awsSignedHeaders({
  host, region, service, body, accessKey, secretKey, sessionToken, extraHeaders,
}) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const headers = { ...extraHeaders, Host: host, "X-Amz-Date": amzDate };
  if (sessionToken) headers["X-Amz-Security-Token"] = sessionToken;

  const signedNames = Object.keys(headers).map((n) => n.toLowerCase()).sort();
  const keyFor = (lower) => Object.keys(headers).find((n) => n.toLowerCase() === lower);
  const canonicalHeaders = signedNames
    .map((name) => `${name}:${String(headers[keyFor(name)]).trim()}\n`)
    .join("");
  const signedHeaders = signedNames.join(";");
  const payloadHash = createHash("sha256").update(body, "utf8").digest("hex");
  const canonicalRequest = [
    "POST", "/", "", canonicalHeaders, signedHeaders, payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  const sign = (key, message) =>
    createHmac("sha256", key).update(message, "utf8").digest();
  const signingKey = sign(
    sign(sign(sign("AWS4" + secretKey, dateStamp), region), service),
    "aws4_request",
  );
  const signature = createHmac("sha256", signingKey)
    .update(stringToSign, "utf8")
    .digest("hex");

  headers.Authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}
