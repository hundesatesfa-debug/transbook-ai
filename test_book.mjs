/** Offline tests for book processing. Run: node --test test_book.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import {
  pagesToBlocks,
  chunkBlocks,
  chunkToText,
  applyTranslation,
  cleanText,
  estimateCost,
  paginate,
  tableOfContents,
  splitForMyMemory,
  translateChunkMyMemoryDirect,
} from "./public/book.js";

test("structure detection: chapters, lists, quotes, tables, page numbers", () => {
  const pages = [
    "CHAPTER 1\nThe Beginning\n\nFirst paragraph of the book.\n\n42",
    "- apples\n- oranges\n- bananas\n\n> A wise quote here\n> second line",
    "Name\tAge\tCity\nAbebe\t30\tAdama\nChaltu\t25\tHawassa",
  ];
  const blocks = pagesToBlocks(pages);
  const types = blocks.map((b) => b.type);
  assert.ok(types.includes("heading"));
  assert.ok(types.includes("list"));
  assert.ok(types.includes("quote"));
  assert.ok(types.includes("table"));
  assert.ok(!blocks.some((b) => b.text === "42"));
  const table = blocks.find((b) => b.type === "table");
  assert.deepEqual(table.rows[1], ["Abebe", "30", "Adama"]);
  assert.equal(tableOfContents(blocks)[0].title, "CHAPTER 1");
});

test("cleaning fixes artifacts and hyphenated breaks", () => {
  assert.equal(cleanText("transla-\ntion  is\uFFFD  good"), "translation is good");
});

test("1000-page scale chunking stays under limits and loses nothing", () => {
  const paragraph = "This is a paragraph of the book with several words in it. ".repeat(8);
  const pages = Array.from({ length: 1000 }, (_, i) =>
    i % 50 === 0
      ? `CHAPTER ${i / 50 + 1}\n\n${paragraph}\n\n${paragraph}`
      : `${paragraph}\n\n${paragraph}`,
  );
  const blocks = pagesToBlocks(pages);
  const chunks = chunkBlocks(blocks, 8000);
  assert.ok(chunks.length > 50);
  for (const chunk of chunks) {
    assert.ok(chunkToText(chunk).length <= 8000 + 2);
  }
  // Round-trip every chunk through a fake translation.
  const out = chunks.flatMap((chunk) =>
    applyTranslation(chunk, chunkToText(chunk).toUpperCase()),
  );
  assert.equal(out.filter((b) => b.type === "heading").length, 20);
  const bookPages = paginate(out, { charsPerPage: 2800, headingStartsPage: true });
  assert.ok(bookPages.length > 100);
});

test("cost estimate follows provider pricing order", () => {
  assert.equal(estimateCost(2_000_000, "microsoft"), 20);
  assert.ok(estimateCost(1_000_000, "google") > estimateCost(1_000_000, "amazon"));
  assert.ok(estimateCost(1_000_000, "amazon") > estimateCost(1_000_000, "microsoft"));
  // No-card engines are free.
  assert.equal(estimateCost(5_000_000, "gemini"), 0);
  assert.equal(estimateCost(5_000_000, "mymemory"), 0);
  assert.equal(estimateCost(5_000_000, "auto"), 0);
});

test("MyMemory direct: pieces stay under the byte limit, paragraphs map back", async () => {
  const long = "ሰላም ለዓለም። ".repeat(80); // multibyte: bytes, not chars
  for (const piece of splitForMyMemory(long)) {
    assert.ok(new TextEncoder().encode(piece).length <= 450);
  }
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    const q = new URL(url).searchParams.get("q");
    return {
      status: 200,
      json: async () => ({
        responseStatus: "200",
        responseData: { translatedText: `[om] ${q}` },
      }),
    };
  };
  const chunk = {
    blocks: [
      { type: "heading", text: "Chapter One", page: 1 },
      { type: "p", text: "The old house stood by the road.", page: 1 },
    ],
    chars: 50,
  };
  const out = await translateChunkMyMemoryDirect(chunk, "en", "om", fakeFetch);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("langpair=en%7Com"));
  const blocks = applyTranslation(chunk, out);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "heading");
  assert.match(blocks[1].text, /^\[om\] The old house/);
});

test("MyMemory direct: quota body becomes a clear daily-limit error", async () => {
  const quotaFetch = async () => ({
    status: 429,
    json: async () => ({
      responseStatus: "429",
      quotaFinished: true,
      responseData: {
        translatedText:
          "MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY",
      },
    }),
  });
  const chunk = { blocks: [{ type: "p", text: "Hello.", page: 1 }], chars: 6 };
  await assert.rejects(
    translateChunkMyMemoryDirect(chunk, "en", "am", quotaFetch),
    /daily limit reached for your connection/,
  );
});
