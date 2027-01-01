/** Offline tests for POST /api/translate handling. Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import { handleTranslate } from "./lib/handler.mjs";

const fakeTranslate = async (text, target, engine, source) =>
  `[${engine ?? "default"} ${source ?? "?"}->${target}] ${text}`;

test("returns translated_text only", async () => {
  const { status, json } = await handleTranslate(
    { text: "Hello", target_language: "am", engine: "amazon" },
    {},
    fakeTranslate,
  );
  assert.equal(status, 200);
  assert.deepEqual(json, { translated_text: "[amazon en->am] Hello" });
});

test("missing engine is passed through for the module default", async () => {
  const { json } = await handleTranslate(
    { text: "Hello", target_language: "fr" },
    {},
    fakeTranslate,
  );
  assert.equal(json.translated_text, "[default en->fr] Hello");
});

test("validates input", async () => {
  assert.equal((await handleTranslate({ text: " ", target_language: "fr" }, {}, fakeTranslate)).status, 400);
  assert.equal((await handleTranslate({ text: "Hello" }, {}, fakeTranslate)).status, 400);
  assert.equal(
    (await handleTranslate({ text: "x".repeat(200_001), target_language: "fr" }, {}, fakeTranslate)).status,
    413,
  );
});

test("access code protects a public site", async () => {
  process.env.TRANSLATE_ACCESS_CODE = "secret-code";
  try {
    const denied = await handleTranslate(
      { text: "Hello", target_language: "fr" }, {}, fakeTranslate,
    );
    assert.equal(denied.status, 401);
    const allowed = await handleTranslate(
      { text: "Hello", target_language: "fr" },
      { "x-access-code": "secret-code" },
      fakeTranslate,
    );
    assert.equal(allowed.status, 200);
  } finally {
    delete process.env.TRANSLATE_ACCESS_CODE;
  }
});

test("unconfigured engine is a clear 503, not a fake translation", async () => {
  const { status, json } = await handleTranslate(
    { text: "Hello", target_language: "fr", engine: "google" },
    {},
    async () => {
      throw new Error("Google Cloud Translation is not configured: set GOOGLE_TRANSLATE_API_KEY");
    },
  );
  assert.equal(status, 503);
  assert.match(json.error, /GOOGLE_TRANSLATE_API_KEY/);
});

test("gemini and mymemory engines pass through with source language", async () => {
  const gemini = await handleTranslate(
    { text: "Hello", target_language: "am", engine: "gemini" },
    {},
    fakeTranslate,
  );
  assert.equal(gemini.status, 200);
  assert.equal(gemini.json.translated_text, "[gemini en->am] Hello");
  const mm = await handleTranslate(
    { text: "Bonjour", target_language: "om", engine: "mymemory", source_language: "fr" },
    {},
    fakeTranslate,
  );
  assert.equal(mm.json.translated_text, "[mymemory fr->om] Bonjour");
});

test("gemini without a key is a clear 503; mymemory quota is a 502", async () => {
  const noKey = await handleTranslate(
    { text: "Hello", target_language: "am", engine: "gemini" },
    {},
    async () => {
      throw new Error("Gemini is not configured: set GEMINI_API_KEY");
    },
  );
  assert.equal(noKey.status, 503);
  assert.match(noKey.json.error, /GEMINI_API_KEY/);
  const quota = await handleTranslate(
    { text: "Hello", target_language: "am", engine: "mymemory" },
    {},
    async () => {
      throw new Error("MyMemory free daily limit reached.");
    },
  );
  assert.equal(quota.status, 502);
  assert.match(quota.json.error, /daily limit/);
});
