/**
 * Book-processing helpers, shared by the page and the tests.
 * No DOM: extraction -> blocks -> chunks -> layout pages, plus the
 * browser-direct MyMemory translator (fetch is injectable for tests).
 */

const HEADING_PATTERNS = [
  /^(chapter|part|section|book)\s+([0-9]+|[ivxlcdm]+)\b/i,
  /^(ምዕራፍ|ክፍል)\s*\S+/,
  /^[0-9]{1,3}[.)]\s+\S.{0,60}$/,
];

/** Is this short line probably a chapter/section heading? */
export function isHeading(line) {
  const text = line.trim();
  if (!text || text.length > 90) return false;
  if (HEADING_PATTERNS.some((pattern) => pattern.test(text))) return true;
  // Short line, mostly uppercase letters, no sentence-ending punctuation.
  const letters = text.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ]/g, "");
  return (
    letters.length >= 4 &&
    letters === letters.toUpperCase() &&
    !/[.!?;:,]$/.test(text)
  );
}

/** Post-translation / extraction cleaning: artifacts, spacing, broken lines. */
export function cleanText(text) {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g, "")
    .replace(/\u00AD/g, "") // soft hyphens
    .replace(/([a-z])\-\n\s*([a-z])/g, "$1$2") // hyphenated line breaks
    .replace(/ {2,}/g, " ") // keep tabs: they mark table cells
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const LIST_ITEM = /^([-*\u2022\u00B7]|\d{1,3}[.)])\s+(.*)$/;
const QUOTE_LINE = /^>\s?(.*)$/;

function tableCells(line) {
  if (line.includes("\t")) return line.split("\t").map((c) => c.trim());
  if ((line.match(/\|/g) || []).length >= 2)
    return line.split("|").map((c) => c.trim()).filter(Boolean);
  return null;
}

/**
 * Turn extracted page texts into blocks: [{type: "heading"|"p", text, page}]
 * Repeated page-number-only lines are dropped.
 */
export function pagesToBlocks(pages) {
  const blocks = [];
  pages.forEach((pageText, index) => {
    const page = index + 1;
    for (const rawParagraph of cleanText(pageText).split(/\n\s*\n/)) {
      let lines = rawParagraph
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .filter((line) => !/^[0-9]{1,5}$/.test(line)); // page numbers
      if (!lines.length) continue;

      // Table: two or more rows of tab/pipe separated cells.
      const rows = lines.map(tableCells);
      if (rows.length >= 2 && rows.every((r) => r && r.length >= 2)) {
        blocks.push({
          type: "table",
          rows,
          text: rows.map((r) => r.join("\t")).join("\n"),
          page,
        });
        continue;
      }
      // List: most lines are list items.
      const items = lines.map((line) => line.match(LIST_ITEM)?.[2]);
      if (lines.length >= 2 && items.filter(Boolean).length >= lines.length - 0) {
        blocks.push({ type: "list", items, text: items.join("\n"), page });
        continue;
      }
      // Quote.
      if (lines.every((line) => QUOTE_LINE.test(line))) {
        const text = lines.map((l) => l.replace(QUOTE_LINE, "$1")).join(" ");
        blocks.push({ type: "quote", text, page });
        continue;
      }
      if (lines.length > 1 && isHeading(lines[0])) {
        blocks.push({ type: "heading", text: lines[0], page });
        lines = lines.slice(1);
      }
      const text = lines.join(" ").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const quoted = /^["\u201C].*["\u201D]$/.test(text) && text.length < 600;
      blocks.push({
        type: isHeading(text) ? "heading" : quoted ? "quote" : "p",
        text,
        page,
      });
    }
  });
  return blocks;
}

/** Plain pasted text -> blocks (single virtual page). */
export function textToBlocks(text) {
  return pagesToBlocks([text]);
}

/**
 * Group blocks into translation chunks under `maxChars`, breaking only
 * between blocks so headings and paragraphs survive. A single block
 * longer than the limit is split on sentence boundaries.
 * Returns [{blocks: [...], chars}] where blocks may be split copies.
 */
export function chunkBlocks(blocks, maxChars = 8000) {
  const pieces = [];
  for (const block of blocks) {
    if (block.text.length <= maxChars) {
      pieces.push(block);
      continue;
    }
    let rest = block.text;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf(". ", maxChars);
      if (cut < maxChars * 0.4) cut = rest.lastIndexOf(" ", maxChars);
      if (cut <= 0) cut = maxChars;
      pieces.push({ ...block, type: "p", text: rest.slice(0, cut + 1).trim() });
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) pieces.push({ ...block, type: "p", text: rest });
  }

  const chunks = [];
  let current = [];
  let chars = 0;
  for (const piece of pieces) {
    const size = piece.text.length + 2; // paragraph separator
    if (current.length && chars + size > maxChars) {
      chunks.push({ blocks: current, chars });
      current = [];
      chars = 0;
    }
    current.push(piece);
    chars += size;
  }
  if (current.length) chunks.push({ blocks: current, chars });
  return chunks;
}

/** Join a chunk's blocks for one translation request. */
export function chunkToText(chunk) {
  return chunk.blocks.map((block) => block.text).join("\n\n");
}

/**
 * Map a translated chunk back onto its blocks. Providers normally keep
 * blank-line paragraph breaks; if the counts differ, the whole chunk
 * becomes paragraphs so no text is ever lost.
 */
export function applyTranslation(chunk, translatedText) {
  const parts = translatedText
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === chunk.blocks.length) {
    return chunk.blocks.map((block, i) => {
      const text = cleanText(parts[i]);
      if (block.type === "list") {
        const items = text.split("\n").map((l) => l.trim()).filter(Boolean);
        return { ...block, items, text: items.join("\n") };
      }
      if (block.type === "table") {
        const rows = text.split("\n").map((l) => l.split("\t").map((c) => c.trim()));
        return { ...block, rows, text };
      }
      return { ...block, text };
    });
  }
  return parts.map((text) => ({
    type: isHeading(text) ? "heading" : "p",
    text,
    page: chunk.blocks[0]?.page ?? 1,
  }));
}

export function countWords(text) {
  return (text.match(/\S+/g) || []).length;
}

/**
 * Split text into pieces MyMemory accepts (500 bytes per lookup; stay
 * safely under it), preferring sentence, then word boundaries.
 */
export function splitForMyMemory(text, maxBytes = 450) {
  const encoder = new TextEncoder();
  const pieces = [];
  let rest = String(text).trim();
  while (rest && encoder.encode(rest).length > maxBytes) {
    // Longest prefix that fits, found by shrinking from a char estimate.
    let cut = Math.min(rest.length, maxBytes);
    while (cut > 1 && encoder.encode(rest.slice(0, cut)).length > maxBytes) {
      cut = Math.floor(cut * 0.9);
    }
    const window = rest.slice(0, cut);
    let split = Math.max(
      window.lastIndexOf(". "), window.lastIndexOf("! "),
      window.lastIndexOf("? "), window.lastIndexOf("። "),
    );
    if (split < cut * 0.4) split = window.lastIndexOf(" ");
    if (split <= 0) split = cut;
    pieces.push(rest.slice(0, split + 1).trim());
    rest = rest.slice(split + 1).trim();
  }
  if (rest) pieces.push(rest);
  return pieces.filter(Boolean);
}

/**
 * Translate one chunk straight from the visitor's browser to MyMemory.
 *
 * Why not through our server? MyMemory's free anonymous allowance
 * (about 5,000 characters/day) is counted per IP address. Routed via
 * the server, every visitor shares the hosting platform's IP pool, so
 * the allowance is usually already exhausted by strangers. Called
 * directly from the browser (MyMemory allows cross-origin GETs), each
 * visitor spends their own allowance instead. No key, no account.
 *
 * `fetchImpl` is injectable for tests. Returns text with the same
 * blank-line paragraph breaks as the chunk, so applyTranslation maps
 * it back onto the blocks one-to-one.
 */
export async function translateChunkMyMemoryDirect(
  chunk, sourceLanguage, targetLanguage, fetchImpl = fetch,
) {
  const source = (sourceLanguage || "en").trim().toLowerCase();
  const target = (targetLanguage || "").trim().toLowerCase();
  if (source.split("-")[0] === target.split("-")[0]) {
    return chunkToText(chunk);
  }
  const translatedBlocks = [];
  for (const block of chunk.blocks) {
    const translatedLines = [];
    for (const line of block.text.split("\n")) {
      if (!line.trim()) { translatedLines.push(line); continue; }
      const parts = [];
      for (const piece of splitForMyMemory(line)) {
        const params = new URLSearchParams({
          q: piece, langpair: `${source}|${target}`,
        });
        const response = await fetchImpl(
          `https://api.mymemory.translated.net/get?${params}`,
        );
        const data = await response.json().catch(() => ({}));
        const result = data?.responseData?.translatedText;
        const status = String(data?.responseStatus ?? response.status);
        const upper = `${result || ""} ${data?.responseDetails || ""}`
          .toUpperCase();
        if (
          data?.quotaFinished || ["403", "429"].includes(status) ||
          upper.includes("USED ALL AVAILABLE FREE TRANSLATIONS")
        ) {
          throw new Error(
            "MyMemory free daily limit reached for your connection. " +
            "Your finished parts are saved — resume tomorrow, or " +
            "switch to Gemini (free, no card) for a bigger limit.",
          );
        }
        if (typeof result !== "string" || status !== "200") {
          throw new Error(
            `MyMemory translation failed (status ${status}). ` +
            "Check the source language and try again.",
          );
        }
        parts.push(result
          .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
          .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&"));
      }
      translatedLines.push(parts.join(" "));
    }
    translatedBlocks.push(translatedLines.join("\n"));
  }
  return translatedBlocks.join("\n\n");
}

/**
 * Rough provider cost estimate for the warning shown before translating.
 * Prices per million characters, standard tiers (check provider pricing;
 * free tiers cover small books). Returns USD.
 */
export const PRICE_PER_MILLION = {
  gemini: 0, // free AI Studio tier, no card (daily request limit)
  mymemory: 0, // free, no key (small daily limit)
  auto: 0, // Auto prefers the free engines first
  microsoft: 10,
  amazon: 15,
  google: 20,
};

export function estimateCost(chars, engine) {
  const rate = PRICE_PER_MILLION[engine] ?? PRICE_PER_MILLION.microsoft;
  return (chars / 1_000_000) * rate;
}

/**
 * Paginate blocks for preview/print. `charsPerPage` is an approximation
 * from page size + font settings; headings start a new page in Book mode.
 * Returns an array of pages, each an array of blocks.
 */
export function paginate(blocks, { charsPerPage = 2800, headingStartsPage = false } = {}) {
  const pages = [];
  let page = [];
  let used = 0;
  for (const block of blocks) {
    const size = block.type === "image" ? 1400 : block.text.length + (block.type === "heading" ? 220 : 60);
    if (
      page.length &&
      (used + size > charsPerPage ||
        (headingStartsPage && block.type === "heading"))
    ) {
      pages.push(page);
      page = [];
      used = 0;
    }
    page.push(block);
    used += size;
  }
  if (page.length) pages.push(page);
  return pages.length ? pages : [[]];
}

export function tableOfContents(blocks) {
  return blocks
    .filter((block) => block.type === "heading")
    .map((block) => ({ title: block.text, sourcePage: block.page }));
}
