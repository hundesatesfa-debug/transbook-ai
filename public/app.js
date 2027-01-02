import {
  pagesToBlocks, textToBlocks, chunkBlocks, chunkToText, applyTranslation,
  countWords, estimateCost, paginate, tableOfContents,
  translateChunkMyMemoryDirect,
} from "/book.js";

const $ = (id) => document.getElementById(id);
const RTL = new Set(["ar", "ur", "fa", "he"]);
const NOT_ON_AMAZON = new Set(["om", "ti"]);
const PDFJS_URL = "/vendor/pdf.min.mjs";
const PDFJS_WORKER = "/vendor/pdf.worker.min.mjs";
const JSZIP_URL = "/vendor/jszip.min.js";
const LIBRARY_KEY = "translated-books-library";
const PROFILE_KEY = "transbook-local-profile";
const LANG_NAMES = {am:"Amharic",om:"Afan Oromo",en:"English",ti:"Tigrinya",ar:"Arabic",fr:"French",es:"Spanish",pt:"Portuguese",de:"German",it:"Italian",nl:"Dutch",ru:"Russian",uk:"Ukrainian",tr:"Turkish",fa:"Persian",ur:"Urdu",hi:"Hindi",bn:"Bengali",sw:"Swahili",so:"Somali",zh:"Chinese",ja:"Japanese",ko:"Korean"};
const COVER_COLORS = ["#0b1f3a","#14532d","#7f1d1d","#3b0764","#111827","#7c2d12"];
const TEMPLATES = [
  ["classic","Classic","Centered chapters, serif text. For most books."],
  ["modern","Modern","Clean sans text, ruled chapter headings."],
  ["academic","Academic","Formal headings. For study and research books."],
  ["novel","Novel","Quiet, literary pages for fiction."],
  ["custom","Custom","Your font and chapter style, your rules."],
];

async function loadZip() {
  if (!window.JSZip) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = JSZIP_URL;
      script.onload = resolve;
      script.onerror = () => reject(new Error("Could not load the DOCX/EPUB library. Check your connection."));
      document.head.append(script);
    });
  }
  return window.JSZip;
}

const state = {
  fileName: "", totalPages: 0, blocks: [], allBlocks: [], chapters: [],
  chunks: [], translated: [], images: [], usage: {}, hasOriginal: false,
  doneChunks: 0, running: false, paused: false, cancelled: false,
  previewPage: 0, reviewPage: 0, pdfDoc: null,
};
const selectedEngine = () =>
  document.querySelector('input[name="engine"]:checked')?.value || "auto";
const ENGINE_NOTES = {
  auto: "Auto uses your own API keys first (if you added any below), then the site free chain: Gemini, Groq, OpenRouter, MyMemory.",
  byok: "Your own API keys, tried in your order. If one reaches its limit, the next is tried automatically. Add keys below.",
  gemini: "Gemini is free and needs no card — the site owner adds a free key from aistudio.google.com. Daily free limit; progress is saved if you hit it.",
  groq: "Groq is free and needs no card (console.groq.com). It is the automatic backup: if Gemini reaches its free limit, translation continues on Groq.",
  openrouter: "OpenRouter free models need no card (openrouter.ai). Third in the automatic chain: Gemini, then Groq, then OpenRouter.",
  mymemory: "MyMemory is free with no key and no account, and runs straight from your browser so you get your own daily allowance (about 5,000 characters). Best for short books or testing. Choose the book's language above.",
  microsoft: "Microsoft Translator needs a server key; Azure requires a card even for its free tier.",
  google: "Google Cloud Translation needs a server key and a billing card.",
  amazon: "Amazon Translate needs server keys and an AWS payment card.",
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");

function showError(message) {
  for (const id of ["error", "uploadError"]) {
    $(id).hidden = !message;
    $(id).textContent = message || "";
  }
}
function setStatus(message) { $("status").textContent = message || ""; }

/* ---------- Navigation (12 screens) ---------- */
function go(screen) {
  document.querySelectorAll(".screen").forEach((el) =>
    el.classList.toggle("active", el.dataset.screen === screen));
  document.querySelectorAll(".topnav button").forEach((el) =>
    el.classList.toggle("active", el.dataset.go === screen));
  if (screen === "dashboard") renderDashboard();
  if (screen === "library") renderLibrary();
  if (screen === "analysis") renderAnalysis();
  if (screen === "review") renderReview();
  if (screen === "preview" || screen === "designer") renderPreview();
  if (screen === "cover") drawCover();
  window.scrollTo({ top: 0 });
}
document.querySelectorAll("[data-go]").forEach((el) =>
  el.addEventListener("click", () => go(el.dataset.go)));

/* ---------- Theme (remembered) ---------- */
const currentTheme = () => document.documentElement.dataset.theme || "dark";
function paintThemeButton() {
  $("themeToggle").textContent = currentTheme() === "dark" ? "Light" : "Dark";
}
$("themeToggle").addEventListener("click", () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("transbook-theme", next); } catch (e) {}
  paintThemeButton();
});

/* ---------- Local profile (not a public account) ---------- */
function readProfile() {
  try { return JSON.parse(localStorage.getItem(PROFILE_KEY) || "null"); }
  catch (e) { return null; }
}
function paintProfile() {
  const p = readProfile();
  $("profileBtn").textContent = p?.name ? p.name : "Sign in";
  if (p) { $("profileName").value = p.name || ""; $("profileEmail").value = p.email || ""; }
}
$("profileBtn").addEventListener("click", () => go("signin"));
$("saveProfileBtn").addEventListener("click", () => {
  const name = $("profileName").value.trim();
  if (!name) { $("profileStatus").textContent = "Write your name first."; return; }
  try {
    localStorage.setItem(PROFILE_KEY,
      JSON.stringify({ name, email: $("profileEmail").value.trim() }));
  } catch (e) {}
  paintProfile();
  $("profileStatus").textContent = `Saved on this device. Welcome, ${name}.`;
  go("dashboard");
});
$("clearProfileBtn").addEventListener("click", () => {
  try { localStorage.removeItem(PROFILE_KEY); } catch (e) {}
  $("profileName").value = ""; $("profileEmail").value = "";
  paintProfile();
  $("profileStatus").textContent = "Profile removed from this device.";
});

/* ---------- Library (this device) ---------- */
function readLibrary() {
  try { return JSON.parse(localStorage.getItem(LIBRARY_KEY) || "[]"); }
  catch (e) { return []; }
}
function saveToLibrary() {
  if (!state.translated.length) return;
  const entry = {
    id: `${Date.now()}`,
    title: $("docTitle").value.trim() || state.fileName || "Translated book",
    author: $("docAuthor").value.trim(),
    sourceFile: state.fileName,
    language: $("targetLanguage").value,
    engine: selectedEngine(),
    words: state.translated.reduce((s, b) => s + countWords(b.text), 0),
    translated: state.translated,
    original: state.hasOriginal ? state.blocks : [],
    images: state.images,
    savedAt: new Date().toISOString(),
  };
  const library = readLibrary().filter((b) => b.title !== entry.title);
  library.unshift(entry);
  try {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify(library.slice(0, 10)));
  } catch (e) {
    // Too large (often the images): retry without images/original.
    try {
      const slim = library.slice(0, 10).map((b) => ({ ...b, images: [], original: [] }));
      localStorage.setItem(LIBRARY_KEY, JSON.stringify(slim));
    } catch (e2) { /* downloads still work */ }
  }
}
function coverColor(title) {
  let h = 0;
  for (const c of title || "") h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COVER_COLORS[h % COVER_COLORS.length];
}
function openBook(book) {
  state.translated = book.translated || [];
  state.hasOriginal = Boolean(book.original?.length);
  state.blocks = state.hasOriginal ? book.original : book.translated || [];
  state.allBlocks = state.blocks;
  state.images = book.images || [];
  state.chunks = []; state.doneChunks = 0;
  state.fileName = book.sourceFile || book.title;
  $("docTitle").value = book.title;
  $("docAuthor").value = book.author || "";
  if (book.language) $("targetLanguage").value = book.language;
  state.previewPage = 0; state.reviewPage = 0;
  updateDownloadButtons();
  go("preview");
}
function renderLibrary() {
  const grid = $("libraryGrid");
  const library = readLibrary();
  grid.replaceChildren();
  if (!library.length) {
    grid.innerHTML = '<p class="muted">No saved books yet. Translate a book and it will appear here.</p>';
    return;
  }
  for (const book of library) {
    const card = document.createElement("article");
    card.className = "book-card";
    const cover = document.createElement("div");
    cover.className = "book-cover";
    cover.style.background = coverColor(book.title);
    cover.innerHTML = `<div class="t">${esc(book.title)}</div>` +
      `<div class="a">${esc(book.author || "")}</div>`;
    const meta = document.createElement("p");
    meta.className = "note";
    meta.textContent = `${LANG_NAMES[book.language] || book.language} · ${book.engine} · ` +
      `${new Date(book.savedAt).toLocaleDateString()}`;
    const row = document.createElement("div"); row.className = "row";
    const open = document.createElement("button");
    open.className = "primary-btn"; open.textContent = "Open";
    open.addEventListener("click", () => openBook(book));
    const remove = document.createElement("button");
    remove.className = "ghost-btn"; remove.textContent = "Delete";
    remove.addEventListener("click", () => {
      try {
        localStorage.setItem(LIBRARY_KEY,
          JSON.stringify(readLibrary().filter((b) => b.id !== book.id)));
      } catch (e) {}
      renderLibrary();
    });
    row.append(open, remove);
    card.append(cover, meta, row);
    grid.append(card);
  }
}
function renderDashboard() {
  const p = readProfile();
  $("dashTitle").textContent = p?.name ? `Welcome, ${p.name}` : "Dashboard";
  const library = readLibrary();
  const words = library.reduce((s, b) =>
    s + (b.words || (b.translated || []).reduce((x, blk) => x + countWords(blk.text), 0)), 0);
  const langs = new Set(library.map((b) => b.language)).size;
  const stats = [
    [library.length, "Books saved"],
    [words.toLocaleString(), "Words translated"],
    [langs, "Languages"],
    [state.blocks.length ? `${state.doneChunks}/${state.chunks.length}` : "—", "Current book parts"],
  ];
  $("dashStats").innerHTML = stats.map(([v, l]) =>
    `<div class="card"><div class="stat">${v}</div><div class="stat-label">${l}</div></div>`).join("");
  const recent = $("dashRecent");
  if (!library.length) {
    recent.innerHTML = '<p class="muted">No saved books yet. Start your first book.</p>';
  } else {
    recent.replaceChildren();
    for (const book of library.slice(0, 3)) {
      const row = document.createElement("div"); row.className = "row";
      const label = document.createElement("span");
      label.textContent = `${book.title} — ${LANG_NAMES[book.language] || book.language}, ` +
        new Date(book.savedAt).toLocaleDateString();
      const open = document.createElement("button");
      open.className = "ghost-btn"; open.textContent = "Open";
      open.addEventListener("click", () => openBook(book));
      row.append(label, open);
      recent.append(row);
    }
  }
}

/* ---------- Step 1: get the book ---------- */
const dropZone = $("dropZone");
dropZone.addEventListener("click", () => $("fileInput").click());
dropZone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") $("fileInput").click();
});
["dragover", "dragenter"].forEach((event) =>
  dropZone.addEventListener(event, (e) => { e.preventDefault(); dropZone.classList.add("dragging"); }));
["dragleave", "drop"].forEach((event) =>
  dropZone.addEventListener(event, (e) => { e.preventDefault(); dropZone.classList.remove("dragging"); }));
dropZone.addEventListener("drop", (e) => {
  const file = e.dataTransfer.files?.[0];
  if (file) loadFile(file);
});
$("fileInput").addEventListener("change", (e) => {
  if (e.target.files?.[0]) loadFile(e.target.files[0]);
});
$("pageMode").addEventListener("change", () => {
  const range = $("pageMode").value === "range";
  document.querySelectorAll(".range-only").forEach((el) => (el.hidden = !range));
  $("extractBtn").hidden = !(range && state.pdfDoc);
});
$("extractBtn").addEventListener("click", () => extractPages());

function loadFile(file) {
  if (/\.docx$/i.test(file.name)) return loadDocx(file);
  if (/\.txt$/i.test(file.name) || file.type === "text/plain") return loadText(file);
  return loadPdf(file);
}
async function loadText(file) {
  state.fileName = file.name; state.pdfDoc = null; state.images = [];
  if (!$("docTitle").value)
    $("docTitle").value = file.name.replace(/\.txt$/i, "").replace(/[_-]+/g, " ");
  setBook(textToBlocks(await file.text()), "text book");
}
async function loadPdf(file) {
  showError("");
  if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) {
    showError("That file is not a PDF, DOCX or text file. Choose a book file.");
    return;
  }
  state.fileName = file.name;
  $("bookInfo").textContent = `Reading ${file.name}…`;
  try {
    const pdfjs = await import(PDFJS_URL);
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
    state.pdfjs = pdfjs;
    state.pdfDoc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    state.totalPages = state.pdfDoc.numPages;
    $("pageTo").max = state.totalPages;
    $("pageTo").value = state.totalPages;
    if (!$("docTitle").value)
      $("docTitle").value = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ");
    $("extractBtn").hidden = $("pageMode").value !== "range";
    await extractPages();
  } catch (err) {
    showError(`Could not read that PDF: ${err.message || err}`);
    $("bookInfo").textContent = "";
  }
}
async function loadDocx(file) {
  state.fileName = file.name; state.pdfDoc = null; state.images = [];
  $("bookInfo").textContent = `Reading ${file.name}…`;
  try {
    const JSZip = await loadZip();
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const xml = await zip.file("word/document.xml").async("string");
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const blocks = [];
    const textOf = (node) =>
      [...node.getElementsByTagName("w:t")].map((t) => t.textContent).join("");
    for (const node of doc.getElementsByTagName("w:body")[0].children) {
      if (node.tagName === "w:tbl") {
        const rows = [...node.getElementsByTagName("w:tr")].map((row) =>
          [...row.getElementsByTagName("w:tc")].map((cell) => textOf(cell).trim()));
        if (rows.length)
          blocks.push({ type: "table", rows, text: rows.map((r) => r.join("\t")).join("\n"), page: 1 });
      } else if (node.tagName === "w:p") {
        const text = textOf(node).trim();
        if (!text) continue;
        const style = node.getElementsByTagName("w:pStyle")[0]?.getAttribute("w:val") || "";
        const isList = node.getElementsByTagName("w:numPr").length > 0;
        if (/heading|title/i.test(style)) blocks.push({ type: "heading", text, page: 1 });
        else if (isList) {
          const last = blocks[blocks.length - 1];
          if (last?.type === "list") { last.items.push(text); last.text = last.items.join("\n"); }
          else blocks.push({ type: "list", items: [text], text, page: 1 });
        } else blocks.push({ type: "p", text, page: 1 });
      }
    }
    if (!$("docTitle").value)
      $("docTitle").value = file.name.replace(/\.docx$/i, "").replace(/[_-]+/g, " ");
    setBook(blocks, "DOCX book");
  } catch (err) {
    showError(`Could not read that DOCX: ${err.message || err}`);
    $("bookInfo").textContent = "";
  }
}
async function extractPages() {
  if (!state.pdfDoc) return;
  const from = $("pageMode").value === "range" ? Math.max(1, Number($("pageFrom").value) || 1) : 1;
  const to = $("pageMode").value === "range"
    ? Math.min(state.totalPages, Number($("pageTo").value) || state.totalPages)
    : state.totalPages;
  const progress = $("extractProgress");
  progress.hidden = false;
  const pages = [];
  for (let pageNum = from; pageNum <= to; pageNum++) {
    const page = await state.pdfDoc.getPage(pageNum);
    const content = await page.getTextContent();
    pages.push(itemsToText(content.items));
    progress.value = Math.round(((pageNum - from + 1) / (to - from + 1)) * 100);
    $("bookInfo").textContent = `${state.fileName} — extracting page ${pageNum} of ${to}…`;
    if (pageNum % 10 === 0) await tick();
  }
  progress.hidden = true;
  $("bookInfo").textContent = `${state.fileName} — keeping images from the original…`;
  state.images = await extractPdfImages(from, to);
  setBook(pagesToBlocks(pages),
    `${to - from + 1} pages` + (state.images.length ? `, ${state.images.length} images kept` : ""));
}

/** Extract embedded PDF images (best effort, capped). Never blocks text. */
async function extractPdfImages(from, to) {
  const images = [];
  const OPS = state.pdfjs?.OPS;
  if (!OPS || !state.pdfDoc) return images;
  for (let pageNum = from; pageNum <= to && images.length < 30; pageNum++) {
    try {
      const page = await state.pdfDoc.getPage(pageNum);
      const ops = await page.getOperatorList();
      for (let i = 0; i < ops.fnArray.length && images.length < 30; i++) {
        const fn = ops.fnArray[i];
        let img = null;
        if (fn === OPS.paintInlineImageXObject) {
          img = ops.argsArray[i][0];
        } else if (fn === OPS.paintImageXObject || fn === OPS.paintImageMaskXObject) {
          const name = ops.argsArray[i][0];
          img = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), 3000);
            try {
              page.objs.get(name, (obj) => { clearTimeout(timer); resolve(obj); });
            } catch (e) { clearTimeout(timer); resolve(null); }
          });
        }
        const dataUrl = img && pdfImageToDataUrl(img);
        if (dataUrl) images.push({ page: pageNum, dataUrl });
      }
    } catch (e) { /* image extraction is best effort */ }
  }
  return images;
}
function pdfImageToDataUrl(img) {
  try {
    const width = img.width, height = img.height;
    if (!width || !height || (width < 80 && height < 80)) return null;
    const scale = Math.min(1, 800 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (img.bitmap) {
      ctx.drawImage(img.bitmap, 0, 0, canvas.width, canvas.height);
    } else if (img.data && (img.kind === 2 || img.kind === 3)) {
      const source = document.createElement("canvas");
      source.width = width; source.height = height;
      const sctx = source.getContext("2d");
      const imageData = sctx.createImageData(width, height);
      const channels = img.kind === 3 ? 4 : 3;
      for (let px = 0; px < width * height; px++) {
        imageData.data[px * 4] = img.data[px * channels];
        imageData.data[px * 4 + 1] = img.data[px * channels + 1];
        imageData.data[px * 4 + 2] = img.data[px * channels + 2];
        imageData.data[px * 4 + 3] = channels === 4 ? img.data[px * 4 + 3] : 255;
      }
      sctx.putImageData(imageData, 0, 0);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    } else {
      return null; // e.g. 1-bit masks: skip rather than guess
    }
    const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
    return dataUrl.length > 700_000 ? null : dataUrl;
  } catch (e) { return null; }
}

function itemsToText(items) {
  let text = "", lastY = null;
  for (const item of items) {
    if (!("str" in item)) continue;
    const y = item.transform?.[5] ?? 0;
    const height = item.height || 10;
    if (lastY !== null) {
      const gap = Math.abs(lastY - y);
      if (gap > height * 1.9) text += "\n\n";
      else if (gap > height * 0.5) text += "\n";
      else if (text && !text.endsWith(" ") && !item.str.startsWith(" ")) text += " ";
    }
    text += item.str;
    if (item.hasEOL) text += "\n";
    lastY = y;
  }
  return text;
}
$("usePasteBtn").addEventListener("click", () => {
  const text = $("pasteText").value;
  if (!text.trim()) return showError("Paste some text first.");
  state.fileName = "Pasted text"; state.images = [];
  setBook(textToBlocks(text), "pasted text");
});
function loadSample() {
  state.fileName = "Sample book"; state.images = [];
  if (!$("docTitle").value) $("docTitle").value = "The Sample Book";
  setBook(textToBlocks(SAMPLE_BOOK), "sample book");
}
$("sampleBtn").addEventListener("click", loadSample);
$("heroSampleBtn").addEventListener("click", loadSample);

function setBook(blocks, label, force = false) {
  const chars = blocks.reduce((sum, b) => sum + b.text.length, 0);
  if (chars < 200 && !force) {
    showError("Almost no text could be extracted. This PDF is probably scanned images — run OCR below to read the page images.");
    $("bookInfo").textContent = "";
    $("ocrPanel").hidden = !state.pdfDoc;
    go("upload");
    return;
  }
  showError("");
  $("ocrPanel").hidden = true;
  state.allBlocks = blocks;
  state.blocks = blocks;
  state.hasOriginal = true;
  state.usage = {};
  renderUsage();
  buildChapters();
  state.chunks = chunkBlocks(blocks, 8000);
  state.translated = [];
  state.doneChunks = 0;
  state.previewPage = 0; state.reviewPage = 0;
  const words = blocks.reduce((sum, b) => sum + countWords(b.text), 0);
  $("bookInfo").textContent =
    `${state.fileName} — ${label}, ${words.toLocaleString()} words, ` +
    `${chars.toLocaleString()} characters, ${state.chunks.length} translation parts.`;
  $("translateBtn").disabled = false;
  $("translateProgress").hidden = true;
  $("translateProgress").value = 0;
  setStatus(`Ready — ${state.chunks.length} parts to translate. Press Translate book to start.`);
  restoreProgress();
  updateEstimate();
  updateDownloadButtons();
  go("analysis");
}


/* ---------- Chapter selection ---------- */
function buildChapters() {
  const segments = [];
  let current = { title: "Front matter", blocks: [] };
  for (const block of state.allBlocks) {
    if (block.type === "heading" && current.blocks.length) {
      segments.push(current);
      current = { title: block.text, blocks: [block] };
    } else {
      if (block.type === "heading" && !current.blocks.length) current.title = block.text;
      current.blocks.push(block);
    }
  }
  if (current.blocks.length) segments.push(current);
  state.chapters = segments.map((seg) => ({ ...seg, selected: true }));
  const list = $("chapterList");
  if (state.chapters.length <= 1) {
    list.innerHTML = '<p class="note">Whole book (no chapters detected).</p>';
    return;
  }
  list.innerHTML = state.chapters.map((seg, i) => {
    const words = seg.blocks.reduce((sum, b) => sum + countWords(b.text), 0);
    return `<label class="check"><input type="checkbox" data-chapter="${i}" checked> ` +
      `${esc(seg.title.slice(0, 80))} <span class="muted">(${words.toLocaleString()} words)</span></label>`;
  }).join("");
  list.querySelectorAll("[data-chapter]").forEach((box) =>
    box.addEventListener("change", () => {
      state.chapters[Number(box.dataset.chapter)].selected = box.checked;
      applyChapterSelection();
    }));
}
function applyChapterSelection() {
  const selected = state.chapters.filter((c) => c.selected).flatMap((c) => c.blocks);
  if (!selected.length) {
    showError("Select at least one chapter.");
    return;
  }
  showError("");
  const changed = selected.length !== state.blocks.length;
  state.blocks = selected;
  state.chunks = chunkBlocks(selected, 8000);
  if (changed && state.doneChunks > 0) {
    // Selection changed after translating: old parts no longer line up.
    state.translated = [];
    state.doneChunks = 0;
    setStatus(`Chapter selection changed — ${state.chunks.length} parts to translate.`);
  }
  $("translateBtn").disabled = false;
  renderAnalysis();
  updateEstimate();
  updateDownloadButtons();
}

/* ---------- Usage + rough cost counter ---------- */
// Rough USD per million characters, for a warning estimate only.
// Free engines are 0. BYOK prices vary by model; treat as ballpark.
const ROUGH_RATES = {
  auto: 0, gemini: 0, groq: 0, openrouter: 0, mymemory: 0,
  deepseek: 0.5, openai: 2, anthropic: 5, mistral: 0.5, xai: 2,
  together: 0.5, cerebras: 0.5, fireworks: 0.5, sambanova: 0.5,
  perplexity: 1, custom: 1, microsoft: 10, google: 20, amazon: 15,
};
function usageLabel() {
  const engine = selectedEngine();
  if (engine === "byok" || (engine === "auto" && loadByokKeys().length)) {
    const first = loadByokKeys()[0];
    const label = BYOK_PROVIDERS_UI.find(([id]) => id === first?.provider)?.[1];
    return { label: label ? `My keys (${label} first)` : "My keys", rateKey: first?.provider || "custom" };
  }
  return { label: engine, rateKey: engine };
}
function trackUsage(chars, countRevise = true) {
  const { label, rateKey } = usageLabel();
  const entry = state.usage[label] || { requests: 0, chars: 0, rateKey };
  const multiplier = countRevise && $("reviseToggle")?.checked ? 2 : 1;
  entry.requests += multiplier;
  entry.chars += chars * multiplier;
  state.usage[label] = entry;
  renderUsage();
}
function renderUsage() {
  const el = $("usageLine");
  if (!el) return;
  const entries = Object.entries(state.usage);
  if (!entries.length) { el.textContent = ""; return; }
  el.textContent = "Usage this book: " + entries.map(([label, u]) => {
    const cost = (u.chars / 1_000_000) * (ROUGH_RATES[u.rateKey] ?? 1);
    return `${label}: ${u.requests} requests, ${u.chars.toLocaleString()} characters, ` +
      (cost > 0 ? `roughly $${cost.toFixed(2)} (estimate)` : "$0 (free)");
  }).join(" · ");
}

/* ---------- Glossary + revision settings (remembered) ---------- */
function initQualitySettings() {
  try {
    $("instructions").value = localStorage.getItem("transbook-instructions") || "";
    $("reviseToggle").checked = localStorage.getItem("transbook-revise") === "1";
  } catch (e) {}
  $("instructions").addEventListener("input", () => {
    try { localStorage.setItem("transbook-instructions", $("instructions").value); } catch (e) {}
  });
  $("reviseToggle").addEventListener("change", () => {
    try { localStorage.setItem("transbook-revise", $("reviseToggle").checked ? "1" : "0"); } catch (e) {}
  });
}

/* ---------- Quality test: compare engines on one page ---------- */
async function qualityRequest(body) {
  const headers = { "Content-Type": "application/json" };
  const accessCode = $("accessCode").value.trim();
  if (accessCode) headers["x-access-code"] = accessCode;
  const response = await fetch("/api/translate", {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Failed (HTTP ${response.status}).`);
  return data.translated_text ?? "";
}
$("qualityBtn").addEventListener("click", async () => {
  if (!state.blocks.length) { $("qualityStatus").textContent = "Load a book first."; return; }
  const sample = state.blocks.map((b) => b.text).join("\n\n").slice(0, 1500);
  const base = {
    text: sample,
    target_language: $("targetLanguage").value,
    source_language: $("sourceLanguage").value,
    instructions: $("instructions").value.trim(),
    revise: false,
  };
  const columns = [{ label: "Original", run: async () => sample }];
  for (const entry of loadByokKeys().slice(0, 3)) {
    const label = BYOK_PROVIDERS_UI.find(([id]) => id === entry.provider)?.[1] || entry.provider;
    columns.push({
      label: entry.model ? `${label} · ${entry.model}` : label,
      run: () => qualityRequest({ ...base, engine: "byok", api_keys: [entry], fallback_to_site: false }),
    });
  }
  columns.push({
    label: "Site Auto (free chain)",
    run: () => qualityRequest({ ...base, engine: "auto", api_keys: [], fallback_to_site: true }),
  });
  $("qualityBtn").disabled = true;
  $("qualityStatus").textContent = "Translating the sample…";
  $("qualityResults").innerHTML = columns.map((col, i) =>
    `<div class="quality-col"><h4>${esc(col.label)}</h4><p id="qualityCol${i}">…</p></div>`).join("");
  await Promise.all(columns.map(async (col, i) => {
    try {
      const text = await col.run();
      if (i > 0) trackUsage(sample.length, false);
      $(`qualityCol${i}`).textContent = text;
    } catch (err) {
      const el = $(`qualityCol${i}`);
      el.textContent = err.message;
      el.className = "err";
    }
  }));
  $("qualityStatus").textContent = "Done. Compare, then choose that engine above.";
  $("qualityBtn").disabled = false;
});

/* ---------- Analysis ---------- */
function renderAnalysis() {
  const blocks = state.blocks;
  const words = blocks.reduce((s, b) => s + countWords(b.text), 0);
  const chapters = blocks.filter((b) => b.type === "heading").length;
  const stats = [
    [state.totalPages || "—", "Pages"],
    [words.toLocaleString(), "Words"],
    [chapters, "Chapters / headings"],
    [state.chunks.length, "Translation parts"],
  ];
  $("analysisStats").innerHTML = stats.map(([v, l]) =>
    `<div class="card"><div class="stat">${v}</div><div class="stat-label">${l}</div></div>`).join("");
  $("workspaceInfo").textContent = blocks.length
    ? `${state.fileName} → ${LANG_NAMES[$("targetLanguage").value]} · ${state.chunks.length} parts · ${state.doneChunks} done`
    : "Load a book first.";
  updateNote();
}
function updateNote() {
  const engine = selectedEngine();
  const warn = engine === "amazon" && NOT_ON_AMAZON.has($("targetLanguage").value);
  $("engineNote").textContent = warn
    ? "Amazon Translate does not support this language. Gemini, MyMemory, Microsoft or Google will work."
    : ENGINE_NOTES[engine] || "";
  $("sourceField").hidden = !(engine === "mymemory" || engine === "auto");
  updateEstimate();
}
function updateEstimate() {
  if (!state.blocks.length) { $("estimate").textContent = ""; return; }
  const chars = state.blocks.reduce((sum, b) => sum + b.text.length, 0);
  const engine = selectedEngine();
  if (["gemini", "groq", "openrouter", "mymemory", "auto", "byok"].includes(engine)) {
    $("estimate").textContent =
      `About ${chars.toLocaleString()} characters. ${engine === "byok" ? "Charged to your own API keys" : "Free on " + engine} ` +
      `(daily free limits apply; finished parts are saved, so a big book can continue tomorrow).`;
    return;
  }
  $("estimate").textContent =
    `About ${chars.toLocaleString()} characters. At standard prices roughly ` +
    `$${estimateCost(chars, engine).toFixed(2)} on ${engine} (free tiers may cover it). ` +
    `Nothing is charged until you press Translate.`;
}

/* ---------- Bring your own API keys (BYOK) ---------- */
const BYOK_PROVIDERS_UI = [
  ["deepseek", "DeepSeek", "deepseek-chat"],
  ["openai", "OpenAI (ChatGPT)", "gpt-5-mini"],
  ["anthropic", "Anthropic (Claude)", "claude-sonnet-4-5"],
  ["gemini", "Google Gemini", "gemini-3.5-flash-lite"],
  ["groq", "Groq", "openai/gpt-oss-120b"],
  ["openrouter", "OpenRouter", "openrouter/free"],
  ["mistral", "Mistral AI", "mistral-small-latest"],
  ["xai", "xAI (Grok)", "grok-4-fast"],
  ["together", "Together AI", "meta-llama/Llama-3.3-70B-Instruct-Turbo"],
  ["cerebras", "Cerebras", "gpt-oss-120b"],
  ["fireworks", "Fireworks AI", "accounts/fireworks/models/llama-v3p3-70b-instruct"],
  ["sambanova", "SambaNova", "Meta-Llama-3.3-70B-Instruct"],
  ["perplexity", "Perplexity", "sonar"],
  ["custom", "Custom (OpenAI-compatible)", "model name"],
];
function loadByokKeys() {
  try { return JSON.parse(localStorage.getItem("transbook-api-keys") || "[]"); }
  catch { return []; }
}
function saveByokKeys(keys) {
  try { localStorage.setItem("transbook-api-keys", JSON.stringify(keys)); } catch {}
}
function renderByok() {
  const keys = loadByokKeys();
  $("byokList").innerHTML = keys.length
    ? keys.map((entry, i) => {
        const label = BYOK_PROVIDERS_UI.find(([id]) => id === entry.provider)?.[1] || entry.provider;
        return `<div class="row byok-row"><span>${i + 1}. <strong>${esc(label)}</strong> · ${esc(entry.model || "default model")} · key ••••${esc(entry.key.slice(-4))}</span>` +
          `<span><button class="ghost-btn" data-byok-up="${i}" type="button" ${i === 0 ? "disabled" : ""}>↑</button>` +
          `<button class="ghost-btn" data-byok-down="${i}" type="button" ${i === keys.length - 1 ? "disabled" : ""}>↓</button>` +
          `<button class="ghost-btn" data-byok-remove="${i}" type="button">Remove</button></span></div>`;
      }).join("")
    : '<p class="note">No keys added yet. Auto will use the site free engines.</p>';
  $("byokList").querySelectorAll("[data-byok-remove]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const keys2 = loadByokKeys();
      keys2.splice(Number(btn.dataset.byokRemove), 1);
      saveByokKeys(keys2); renderByok();
    }));
  const move = (from, to) => {
    const keys2 = loadByokKeys();
    const [item] = keys2.splice(from, 1);
    keys2.splice(to, 0, item);
    saveByokKeys(keys2); renderByok();
  };
  $("byokList").querySelectorAll("[data-byok-up]").forEach((btn) =>
    btn.addEventListener("click", () => move(Number(btn.dataset.byokUp), Number(btn.dataset.byokUp) - 1)));
  $("byokList").querySelectorAll("[data-byok-down]").forEach((btn) =>
    btn.addEventListener("click", () => move(Number(btn.dataset.byokDown), Number(btn.dataset.byokDown) + 1)));
}
function initByok() {
  const select = $("byokProvider");
  if (!select) return;
  select.innerHTML = BYOK_PROVIDERS_UI.map(([id, label]) =>
    `<option value="${id}">${label}</option>`).join("");
  const syncProvider = () => {
    const [, , model] = BYOK_PROVIDERS_UI.find(([id]) => id === select.value);
    $("byokModel").placeholder = model;
    $("byokBaseField").hidden = select.value !== "custom";
  };
  select.addEventListener("change", syncProvider);
  syncProvider();
  $("byokAddBtn").addEventListener("click", () => {
    const key = $("byokKey").value.trim();
    if (!key) { showError("Paste an API key first."); return; }
    if (select.value === "custom" && !$("byokBaseUrl").value.trim()) {
      showError("Custom provider needs a base URL, e.g. https://api.example.com/v1");
      return;
    }
    const keys = loadByokKeys();
    keys.push({
      provider: select.value,
      key,
      model: $("byokModel").value.trim(),
      base_url: select.value === "custom" ? $("byokBaseUrl").value.trim() : "",
    });
    saveByokKeys(keys);
    $("byokKey").value = "";
    showError("");
    renderByok();
  });
  renderByok();
}

initByok();
initQualitySettings();
document.querySelectorAll('input[name="engine"]')
  .forEach((radio) => radio.addEventListener("change", updateNote));
$("targetLanguage").addEventListener("change", () => { updateNote(); renderAnalysis(); });
$("sourceLanguage").addEventListener("change", updateNote);
$("toWorkspaceBtn").addEventListener("click", () => {
  if (!state.blocks.length) { go("upload"); return; }
  restoreProgress();
  go("workspace");
});

/* ---------- Translation workspace ---------- */
$("translateBtn").addEventListener("click", translateBook);
$("pauseBtn").addEventListener("click", () => {
  state.paused = !state.paused;
  $("pauseBtn").textContent = state.paused ? "Resume" : "Pause";
  if (!state.paused) translateBook();
});
$("cancelBtn").addEventListener("click", () => {
  state.cancelled = true; state.paused = false;
});

async function translateBook() {
  if (state.running || !state.chunks.length) return;
  if (state.doneChunks >= state.chunks.length) {
    setStatus("Already translated. Review it, choose the interior, or download your book.");
    return;
  }
  state.running = true; state.cancelled = false;
  showError("");
  $("translateBtn").disabled = true;
  $("pauseBtn").hidden = false;
  $("cancelBtn").hidden = false;
  const progress = $("translateProgress");
  progress.hidden = false;
  progress.value = Math.round((state.doneChunks / state.chunks.length) * 100);

  while (state.doneChunks < state.chunks.length) {
    if (state.cancelled) {
      setStatus(`Cancelled. ${state.doneChunks} of ${state.chunks.length} parts are translated and kept — press Translate to continue.`);
      break;
    }
    if (state.paused) {
      setStatus(`Paused at part ${state.doneChunks} of ${state.chunks.length}. Press Resume to continue.`);
      break;
    }
    const chunk = state.chunks[state.doneChunks];
    try {
      const translatedText = await translateChunkWithRetry(chunk);
      state.translated.push(...applyTranslation(chunk, translatedText));
      state.doneChunks += 1;
      progress.value = Math.round((state.doneChunks / state.chunks.length) * 100);
      setStatus(`Translating… part ${state.doneChunks} of ${state.chunks.length} (${progress.value}%). You can pause any time; finished parts are kept.`);
      saveProgress();
      renderAnalysis();
      await tick();
    } catch (err) {
      showError(`${err.message} Finished parts are kept — fix the problem and press Translate to continue from part ${state.doneChunks + 1}.`);
      break;
    }
  }
  if (state.doneChunks >= state.chunks.length) {
    setStatus("Done. Review the translation, design the interior and cover, then download.");
    saveToLibrary();
    progress.value = 100;
  }
  state.running = false;
  $("translateBtn").disabled = false;
  $("pauseBtn").hidden = state.doneChunks >= state.chunks.length;
  $("cancelBtn").hidden = true;
  updateDownloadButtons();
}

async function translateChunkWithRetry(chunk) {
  // MyMemory goes browser-direct: its free allowance is per IP, so
  // routing via the server would make every visitor share the host's
  // already-exhausted allowance. Direct, each visitor has their own.
  if (selectedEngine() === "mymemory") {
    trackUsage(chunkToText(chunk).length);
    return translateChunkMyMemoryDirect(
      chunk, $("sourceLanguage").value, $("targetLanguage").value,
    );
  }
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const headers = { "Content-Type": "application/json" };
      const accessCode = $("accessCode").value.trim();
      if (accessCode) headers["x-access-code"] = accessCode;
      const response = await fetch("/api/translate", {
        method: "POST", headers,
        body: JSON.stringify({
          text: chunkToText(chunk),
          target_language: $("targetLanguage").value,
          engine: selectedEngine(),
          source_language: $("sourceLanguage").value,
          api_keys: ["auto", "byok"].includes(selectedEngine()) ? loadByokKeys() : [],
          fallback_to_site: $("byokFallback")?.checked !== false,
          instructions: $("instructions").value.trim(),
          revise: $("reviseToggle").checked,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(data.error || `Translation failed (HTTP ${response.status}).`);
      trackUsage(chunkToText(chunk).length);
      return data.translated_text ?? "";
    } catch (err) {
      lastError = err;
      // Auto with no server key falls back to server-side MyMemory,
      // whose shared-IP allowance is often exhausted. Retry the same
      // chunk browser-direct, on the visitor's own allowance.
      if (["auto", "byok", "gemini", "groq", "openrouter"].includes(selectedEngine()) && /daily limit/i.test(err.message)) {
        return translateChunkMyMemoryDirect(
          chunk, $("sourceLanguage").value, $("targetLanguage").value,
        );
      }
      if (/not configured|Access code|daily limit|rejected the request/i.test(err.message)) throw err;
      await sleep(attempt * 1500);
    }
  }
  throw lastError;
}

function progressKey() {
  const chars = state.blocks.reduce((sum, b) => sum + b.text.length, 0);
  return `book-progress:${state.fileName}:${chars}:${$("targetLanguage").value}:${selectedEngine()}`;
}
function saveProgress() {
  try {
    localStorage.setItem(progressKey(),
      JSON.stringify({ doneChunks: state.doneChunks, translated: state.translated, usage: state.usage }));
  } catch (e) { /* storage full: keep going */ }
}
function restoreProgress() {
  try {
    const saved = JSON.parse(localStorage.getItem(progressKey()) || "null");
    if (saved?.doneChunks > 0 && saved.doneChunks <= state.chunks.length &&
        state.doneChunks === 0) {
      state.doneChunks = saved.doneChunks;
      state.translated = saved.translated || [];
      if (saved.usage) { state.usage = saved.usage; renderUsage(); }
      setStatus(`Found saved progress: ${state.doneChunks} of ${state.chunks.length} parts already translated. Press Translate to continue.`);
      updateDownloadButtons();
    }
  } catch (e) { /* ignore */ }
}

/* ---------- Review editor ---------- */
const REVIEW_PER_PAGE = 12;
function renderReview() {
  const list = $("reviewList");
  list.replaceChildren();
  if (!state.translated.length) {
    $("reviewLabel").textContent = "Nothing to review yet — translate a book first.";
    return;
  }
  const pages = Math.ceil(state.translated.length / REVIEW_PER_PAGE);
  state.reviewPage = Math.min(Math.max(0, state.reviewPage), pages - 1);
  $("reviewLabel").textContent =
    `Blocks ${state.reviewPage * REVIEW_PER_PAGE + 1}–` +
    `${Math.min(state.translated.length, (state.reviewPage + 1) * REVIEW_PER_PAGE)} ` +
    `of ${state.translated.length}`;
  const start = state.reviewPage * REVIEW_PER_PAGE;
  state.translated.slice(start, start + REVIEW_PER_PAGE).forEach((block, i) => {
    const index = start + i;
    const pair = document.createElement("div");
    pair.className = "review-pair";
    const orig = document.createElement("div");
    orig.className = "orig";
    orig.innerHTML = `<div class="kind">${esc(block.type)}</div>` +
      esc(state.blocks[index]?.text || "(original block not paired)");
    const edit = document.createElement("textarea");
    edit.value = block.text;
    edit.setAttribute("aria-label", `Translated block ${index + 1}`);
    edit.addEventListener("input", () => {
      state.translated[index] = { ...state.translated[index], text: edit.value };
      if (block.type === "list")
        state.translated[index].items = edit.value.split("\n").filter(Boolean);
      if (block.type === "table")
        state.translated[index].rows =
          edit.value.split("\n").map((l) => l.split("\t").map((c) => c.trim()));
    });
    pair.append(orig, edit);
    list.append(pair);
  });
}
$("reviewPrev").addEventListener("click", () => { state.reviewPage -= 1; renderReview(); });
$("reviewNext").addEventListener("click", () => { state.reviewPage += 1; renderReview(); });
$("reviewSaveBtn").addEventListener("click", () => {
  saveToLibrary(); saveProgress();
  $("reviewLabel").textContent = "Saved to My Books on this device.";
});

/* ---------- Templates ---------- */
function renderTemplates() {
  const grid = $("templateGrid");
  grid.replaceChildren();
  for (const [value, name, desc] of TEMPLATES) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "template-card" + ($("template").value === value ? " selected" : "");
    card.innerHTML =
      `<div class="template-sample preview ${value}" style="min-height:150px;margin:0;padding:16px">` +
      `<h4>Chapter 1</h4><p>Every long journey begins with a single page.</p></div>` +
      `<h3>${name}</h3><p class="muted">${desc}</p>`;
    card.addEventListener("click", () => {
      $("template").value = value;
      document.querySelector(".custom-only").hidden = value !== "custom";
      renderTemplates();
      go("designer");
    });
    grid.append(card);
  }
}

/* ---------- Designer + live preview ---------- */
function layoutSettings() {
  const size = $("pageSize").value;
  const fontSize = Number($("fontSize").value);
  const base = { A4: 3000, A5: 1800, Letter: 2900 }[size] || 3000;
  return {
    template: $("template").value, pageSize: size, fontSize,
    lineSpacing: Number($("lineSpacing").value),
    margins: Number($("margins").value),
    titlePage: $("titlePage").checked,
    includeToc: $("includeToc").checked,
    dropCap: $("dropCap").checked,
    pageBorder: $("pageBorder").checked,
    fontFamily: $("fontFamily").value,
    chapterStyle: $("chapterStyle").value,
    pageNumbers: $("pageNumbers").checked,
    charsPerPage: Math.round(base * (17 / fontSize) * (1.75 / Number($("lineSpacing").value))),
  };
}

/* ---------- Bilingual + original images in output ---------- */
function displayBlocks() {
  const bilingual = $("bilingualToggle")?.checked && state.hasOriginal;
  const blocks = [];
  state.translated.forEach((block, i) => {
    if (bilingual && state.blocks[i]) blocks.push({ ...state.blocks[i], orig: true });
    blocks.push(block);
  });
  if (!state.images.length) return blocks;
  const images = [...state.images].sort((a, b) => a.page - b.page);
  const out = [];
  let next = 0;
  const imageBlock = (img) => ({
    type: "image", text: `Image from original, page ${img.page}`,
    page: img.page, dataUrl: img.dataUrl,
  });
  for (const block of blocks) {
    out.push(block);
    while (next < images.length && (block.page ?? 1) >= images[next].page) {
      out.push(imageBlock(images[next])); next += 1;
    }
  }
  while (next < images.length) { out.push(imageBlock(images[next])); next += 1; }
  return out;
}

function bookPages() {
  const s = layoutSettings();
  return paginate(displayBlocks(), {
    charsPerPage: s.charsPerPage,
    headingStartsPage: ["classic", "novel", "custom"].includes(s.template),
  });
}
function blockElement(block) {
  if (block.type === "image") {
    const figure = document.createElement("figure");
    const img = document.createElement("img");
    img.src = block.dataUrl; img.alt = block.text;
    const caption = document.createElement("figcaption");
    caption.textContent = block.text;
    figure.append(img, caption);
    return figure;
  }
  if (block.type === "list") {
    const ul = document.createElement("ul");
    if (block.orig) ul.className = "orig-block";
    for (const item of block.items || block.text.split("\n")) {
      const li = document.createElement("li"); li.textContent = item; ul.append(li);
    }
    return ul;
  }
  if (block.type === "quote") {
    const el = document.createElement("blockquote"); el.textContent = block.text; return el;
  }
  if (block.type === "table") {
    const table = document.createElement("table");
    for (const row of block.rows || []) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        const td = document.createElement("td"); td.textContent = cell; tr.append(td);
      }
      table.append(tr);
    }
    return table;
  }
  const el = document.createElement(block.type === "heading" ? "h4" : "p");
  if (block.orig) el.className = "orig-block";
  el.textContent = block.text;
  return el;
}
function paintPreview(previewEl, bodyEl, pageIndex, settings) {
  previewEl.className = `preview ${settings.template}`;
  previewEl.style.fontSize = `${settings.fontSize}px`;
  previewEl.style.lineHeight = settings.lineSpacing;
  previewEl.style.fontFamily = settings.template === "custom" ? settings.fontFamily : "";
  previewEl.dir = RTL.has($("targetLanguage").value) ? "rtl" : "ltr";
  previewEl.classList.toggle("drop-cap", settings.dropCap);
  previewEl.classList.toggle("bordered", settings.pageBorder);
  previewEl.classList.toggle("chapter-left",
    settings.template === "custom" && settings.chapterStyle === "left");
  previewEl.classList.toggle("chapter-smallcaps",
    settings.template === "custom" && settings.chapterStyle === "smallcaps");
  bodyEl.replaceChildren();
  if (!state.translated.length) {
    bodyEl.innerHTML = '<p class="muted">Your translated book will appear here, page by page.</p>';
    return 0;
  }
  const pages = bookPages();
  const page = Math.min(Math.max(0, pageIndex), pages.length - 1);
  if (page === 0) {
    const title = $("docTitle").value.trim();
    const author = $("docAuthor").value.trim();
    if (settings.titlePage && title) {
      const h = document.createElement("h3"); h.textContent = title; bodyEl.append(h);
    }
    if (settings.titlePage && author) {
      const p = document.createElement("p"); p.className = "author";
      p.textContent = author; bodyEl.append(p);
    }
    if (settings.includeToc) {
      const toc = tableOfContents(state.translated);
      if (toc.length > 1) {
        const t = document.createElement("h4"); t.textContent = "Contents"; bodyEl.append(t);
        const list = document.createElement("ol");
        for (const entry of toc.slice(0, 60)) {
          const li = document.createElement("li"); li.textContent = entry.title; list.append(li);
        }
        bodyEl.append(list);
      }
    }
  }
  for (const block of pages[page]) bodyEl.append(blockElement(block));
  if (settings.pageNumbers) {
    const num = document.createElement("p");
    num.className = "page-number"; num.textContent = page + 1; bodyEl.append(num);
  }
  return pages.length;
}
function renderPreview() {
  const settings = layoutSettings();
  const total = paintPreview($("preview"), $("previewBody"), state.previewPage, settings);
  paintPreview($("designerPreview"), $("designerPreviewBody"), 0, settings);
  $("pageLabel").textContent = total
    ? `Page ${Math.min(state.previewPage, total - 1) + 1} of ${total}` +
      (state.chunks.length && state.doneChunks < state.chunks.length
        ? ` (translated so far: ${state.doneChunks}/${state.chunks.length} parts)` : "")
    : state.blocks.length ? "Book loaded — translate it first" : "No book yet";
}
$("bilingualToggle").addEventListener("change", () => { state.previewPage = 0; renderPreview(); });
$("prevPageBtn").addEventListener("click", () => {
  state.previewPage = Math.max(0, state.previewPage - 1); renderPreview();
});
$("nextPageBtn").addEventListener("click", () => {
  state.previewPage += 1; renderPreview();
});
["template","pageSize","fontSize","lineSpacing","margins","titlePage","includeToc",
 "pageNumbers","dropCap","pageBorder","fontFamily","chapterStyle","docTitle","docAuthor"]
 .forEach((id) => $(id).addEventListener("input", () => {
   document.querySelector(".custom-only").hidden = $("template").value !== "custom";
   renderTemplates();
   renderPreview();
 }));

/* ---------- Downloads ---------- */
function updateDownloadButtons() {
  const ready = state.translated.length > 0;
  for (const id of ["pdfBtn","downloadTxtBtn","downloadHtmlBtn","downloadDocxBtn","downloadEpubBtn","shareBtn","shareHtmlBtn","listenPlayBtn"])
    $(id).disabled = !ready;
}
function safeName() {
  return ($("docTitle").value.trim() || "translated-book")
    .replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "translated-book";
}
function download(blob, filename) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}
function translatedPlainText() {
  const head = [$("docTitle").value.trim(), $("docAuthor").value.trim()]
    .filter(Boolean).join("\n");
  const body = displayBlocks().map((b) =>
    b.type === "image" ? `[${b.text}]` : b.orig ? `[Original] ${b.text}` : b.text,
  ).join("\n\n");
  return head ? `${head}\n\n${body}` : body;
}
$("downloadTxtBtn").addEventListener("click", () =>
  download(new Blob([translatedPlainText()], { type: "text/plain;charset=utf-8" }),
    `${safeName()}-${$("targetLanguage").value}.txt`));
$("downloadHtmlBtn").addEventListener("click", () =>
  download(new Blob([bookHtml()], { type: "text/html;charset=utf-8" }),
    `${safeName()}-${$("targetLanguage").value}.html`));
$("pdfBtn").addEventListener("click", () => {
  const settings = layoutSettings();
  let style = $("printStyle");
  if (!style) {
    style = document.createElement("style");
    style.id = "printStyle";
    document.head.append(style);
  }
  style.textContent = `@page { size: ${settings.pageSize}; margin: ${settings.margins}mm; }`;
  $("printArea").innerHTML = bookHtmlBody();
  document.title = safeName();
  window.print();
});
window.addEventListener("afterprint", () => { $("printArea").innerHTML = ""; });

function bookHtmlBody() {
  const settings = layoutSettings();
  const title = $("docTitle").value.trim();
  const author = $("docAuthor").value.trim();
  let html = `<div class="print-book ${settings.template}" ` +
    `style="font-size:${settings.fontSize}px;line-height:${settings.lineSpacing}" ` +
    `dir="${RTL.has($("targetLanguage").value) ? "rtl" : "ltr"}">`;
  if (settings.titlePage && title) html += `<h1 class="print-title">${esc(title)}</h1>`;
  if (settings.titlePage && author) html += `<p class="author">${esc(author)}</p>`;
  if (settings.includeToc) {
    const toc = tableOfContents(state.translated);
    if (toc.length > 1)
      html += `<h2>Contents</h2><ol>` + toc.map((e) => `<li>${esc(e.title)}</li>`).join("") + "</ol>";
  }
  for (const block of displayBlocks()) {
    if (block.type === "image")
      html += `<figure><img src="${block.dataUrl}" alt="${esc(block.text)}"><figcaption>${esc(block.text)}</figcaption></figure>`;
    else if (block.type === "heading") html += `<h2 class="chapter">${esc(block.text)}</h2>`;
    else if (block.type === "list")
      html += "<ul>" + (block.items || []).map((i) => `<li>${esc(i)}</li>`).join("") + "</ul>";
    else if (block.type === "quote") html += `<blockquote>${esc(block.text)}</blockquote>`;
    else if (block.type === "table")
      html += "<table>" + (block.rows || []).map((r) =>
        "<tr>" + r.map((c) => `<td>${esc(c)}</td>`).join("") + "</tr>").join("") + "</table>";
    else html += `<p${block.orig ? ' class="orig-block"' : ""}>${esc(block.text)}</p>`;
  }
  return html + "</div>";
}
function bookHtml() {
  return `<!doctype html><html><head><meta charset="utf-8">` +
    `<title>${safeName()}</title><style>` +
    `body{font-family:Georgia,serif;max-width:720px;margin:40px auto;padding:0 20px}` +
    `h1{text-align:center} .author{text-align:center;color:#555}` +
    `h2.chapter{margin-top:2em} p{margin:0 0 1em;text-align:justify}` +
    `</style></head><body>${bookHtmlBody()}</body></html>`;
}

const xmlEsc = (s) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;")
  .replace(/>/g,"&gt;").replace(/"/g,"&quot;");

$("downloadDocxBtn").addEventListener("click", async () => {
  try {
    const JSZip = await loadZip();
    const settings = layoutSettings();
    const title = $("docTitle").value.trim();
    const author = $("docAuthor").value.trim();
    const para = (text, style) =>
      `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}` +
      `<w:r><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p>`;
    let body = "";
    if (settings.titlePage && title) body += para(title, "Title");
    if (settings.titlePage && author) body += para(author, "Subtitle");
    if (settings.includeToc) {
      const toc = tableOfContents(state.translated);
      if (toc.length > 1) {
        body += para("Contents", "Heading1");
        for (const entry of toc) body += para(entry.title, "TOC1");
      }
    }
    for (const block of displayBlocks()) {
      if (block.type === "image") body += para(`[${block.text} — see HTML edition for the image]`, "Quote");
      else if (block.type === "heading") body += para(block.text, block.orig ? "Quote" : "Heading1");
      else if (block.type === "list")
        for (const item of block.items || []) body += para(item, "ListParagraph");
      else if (block.type === "quote") body += para(block.text, "Quote");
      else if (block.type === "table") {
        body += `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr>` +
          (block.rows || []).map((row) =>
            "<w:tr>" + row.map((cell) => `<w:tc>${para(cell)}</w:tc>`).join("") + "</w:tr>").join("") +
          "</w:tbl>";
      } else body += para(block.text);
    }
    const documentXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body>${body}</w:body></w:document>`;
    const zip = new JSZip();
    zip.file("[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`);
    zip.folder("_rels").file(".rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
      `</Relationships>`);
    zip.folder("word").file("document.xml", documentXml);
    const blob = await zip.generateAsync({
      type: "blob",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    download(blob, `${safeName()}-${$("targetLanguage").value}.docx`);
  } catch (err) { showError(`DOCX failed: ${err.message || err}`); }
});

$("downloadEpubBtn").addEventListener("click", async () => {
  try {
    const JSZip = await loadZip();
    const title = $("docTitle").value.trim() || "Translated Book";
    const author = $("docAuthor").value.trim() || "Unknown";
    const lang = $("targetLanguage").value;
    const chapters = [{ title, blocks: [] }];
    for (const block of displayBlocks()) {
      if (block.type === "heading" && !block.orig && chapters[chapters.length - 1].blocks.length)
        chapters.push({ title: block.text, blocks: [block] });
      else chapters[chapters.length - 1].blocks.push(block);
    }
    const chapterXhtml = (chapter) =>
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${xmlEsc(chapter.title)}</title></head><body>` +
      chapter.blocks.map((block) => {
        if (block.type === "image") return `<p><em>[${xmlEsc(block.text)} — see HTML edition for the image]</em></p>`;
        if (block.type === "heading" && !block.orig) return `<h2>${xmlEsc(block.text)}</h2>`;
        if (block.type === "list")
          return "<ul>" + (block.items || []).map((i) => `<li>${xmlEsc(i)}</li>`).join("") + "</ul>";
        if (block.type === "quote") return `<blockquote>${xmlEsc(block.text)}</blockquote>`;
        if (block.type === "table")
          return "<table>" + (block.rows || []).map((r) =>
            "<tr>" + r.map((c) => `<td>${xmlEsc(c)}</td>`).join("") + "</tr>").join("") + "</table>";
        return `<p${block.orig ? ' class="orig"' : ""}>${xmlEsc(block.text)}</p>`;
      }).join("") + "</body></html>";
    const zip = new JSZip();
    zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
    zip.folder("META-INF").file("container.xml",
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">` +
      `<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
    const oebps = zip.folder("OEBPS");
    chapters.forEach((chapter, i) => oebps.file(`chapter${i + 1}.xhtml`, chapterXhtml(chapter)));
    oebps.file("content.opf",
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">` +
      `<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      `<dc:identifier id="bookid">urn:uuid:${crypto.randomUUID()}</dc:identifier>` +
      `<dc:title>${xmlEsc(title)}</dc:title><dc:creator>${xmlEsc(author)}</dc:creator>` +
      `<dc:language>${lang}</dc:language>` +
      `<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</meta></metadata>` +
      `<manifest>` + chapters.map((_, i) =>
        `<item id="ch${i + 1}" href="chapter${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join("") +
      `</manifest><spine>` + chapters.map((_, i) =>
        `<itemref idref="ch${i + 1}"/>`).join("") + `</spine></package>`);
    const blob = await zip.generateAsync({ type: "blob", mimeType: "application/epub+zip" });
    download(blob, `${safeName()}-${lang}.epub`);
  } catch (err) { showError(`EPUB failed: ${err.message || err}`); }
});

/* ---------- Cover Studio ---------- */
function wrapText(ctx, text, maxWidth) {
  const words = (text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = word; }
    else line = test;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}
function drawCover() {
  const canvas = $("coverCanvas");
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const bg = $("coverColor").value;
  const style = $("coverStyle").value;
  const light = bg === "#f5f0e6";
  const fg = light ? "#1c1a15" : "#f5f0e6";
  const accent = light ? "#0b3d91" : "#d9a441";
  const title = $("coverTitle").value.trim() || $("docTitle").value.trim() || "Your Book Title";
  const subtitle = $("coverSubtitle").value.trim();
  const author = $("coverAuthor").value.trim() || $("docAuthor").value.trim() || "Author Name";
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = fg; ctx.textAlign = "center";
  if (style === "band") {
    ctx.fillStyle = accent; ctx.fillRect(0, H * 0.32, W, H * 0.3);
    ctx.fillStyle = light ? "#ffffff" : "#14100a";
  }
  if (style === "classic") {
    ctx.strokeStyle = accent; ctx.lineWidth = 3;
    ctx.strokeRect(48, 48, W - 96, H - 96);
  }
  if (style === "modern") {
    ctx.fillStyle = accent; ctx.fillRect(0, 0, 18, H);
    ctx.textAlign = "left";
  }
  const x = style === "modern" ? 90 : W / 2;
  const maxW = W - (style === "modern" ? 180 : 160);
  ctx.font = style === "minimal" ? "300 64px Arial" : "700 72px Georgia, serif";
  let y = style === "band" ? H * 0.42 : H * 0.3;
  for (const line of wrapText(ctx, title, maxW)) { ctx.fillText(line, x, y); y += 84; }
  if (subtitle) {
    ctx.font = "400 34px Arial";
    y += 16;
    for (const line of wrapText(ctx, subtitle, maxW)) { ctx.fillText(line, x, y); y += 44; }
  }
  ctx.fillStyle = fg;
  ctx.font = "600 38px Arial";
  ctx.fillText(author.toUpperCase(), x, H * 0.88);
  ctx.font = "400 24px Arial";
  ctx.fillStyle = accent;
  ctx.fillText("TransBook AI", x, H * 0.93);
}
["coverTitle","coverSubtitle","coverAuthor","coverStyle","coverColor"]
  .forEach((id) => $(id).addEventListener("input", drawCover));
$("coverDownloadBtn").addEventListener("click", () => {
  drawCover();
  $("coverCanvas").toBlob((blob) => {
    if (blob) download(blob, `${safeName()}-cover.png`);
  }, "image/png");
});


/* ---------- OCR for scanned PDFs (Tesseract.js, loaded on click) ---------- */
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
$("ocrBtn").addEventListener("click", runOcr);
async function runOcr() {
  if (!state.pdfDoc) { $("ocrStatus").textContent = "Load a PDF first."; return; }
  const from = $("pageMode").value === "range" ? Math.max(1, Number($("pageFrom").value) || 1) : 1;
  let to = $("pageMode").value === "range"
    ? Math.min(state.totalPages, Number($("pageTo").value) || state.totalPages)
    : state.totalPages;
  const MAX_OCR_PAGES = 300;
  if (to - from + 1 > MAX_OCR_PAGES) {
    to = from + MAX_OCR_PAGES - 1;
    $("ocrStatus").textContent =
      `OCR is capped at ${MAX_OCR_PAGES} pages per run — doing pages ${from}–${to}. Use a page range for the rest.`;
  }
  $("ocrBtn").disabled = true;
  const progress = $("ocrProgress");
  progress.hidden = false; progress.value = 0;
  try {
    if (!window.Tesseract) {
      $("ocrStatus").textContent = "Loading OCR engine…";
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = TESSERACT_URL;
        script.onload = resolve;
        script.onerror = () => reject(new Error(
          "Could not load the OCR engine. OCR needs an internet connection the first time — check your connection and try again."));
        document.head.append(script);
      });
    }
    const worker = await window.Tesseract.createWorker($("ocrLang").value);
    const pages = [];
    try {
      for (let pageNum = from; pageNum <= to; pageNum++) {
        $("ocrStatus").textContent = `OCR page ${pageNum} of ${to}…`;
        const page = await state.pdfDoc.getPage(pageNum);
        const viewport = page.getViewport({ scale: 2 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.min(2200, Math.floor(viewport.width));
        canvas.height = Math.floor(viewport.height * (canvas.width / viewport.width));
        await page.render({
          canvasContext: canvas.getContext("2d"),
          viewport: page.getViewport({ scale: canvas.width / page.getViewport({ scale: 1 }).width }),
        }).promise;
        const { data } = await worker.recognize(canvas);
        pages.push(data.text || "");
        progress.value = Math.round(((pageNum - from + 1) / (to - from + 1)) * 100);
        await tick();
      }
    } finally {
      await worker.terminate().catch(() => {});
    }
    progress.hidden = true;
    const blocks = pagesToBlocks(pages);
    const chars = blocks.reduce((sum, b) => sum + b.text.length, 0);
    if (chars < 200) {
      $("ocrStatus").textContent =
        "OCR found almost no text. Try the other OCR language, or a clearer scan.";
      return;
    }
    state.images = [];
    setBook(blocks, `OCR, ${to - from + 1} pages`, true);
  } catch (err) {
    progress.hidden = true;
    $("ocrStatus").textContent = err.message || String(err);
  } finally {
    $("ocrBtn").disabled = false;
  }
}

/* ---------- Audiobook (device voices, no key) ---------- */
const SPEECH_LANGS = { am: "am-ET", om: "om-ET", ti: "ti-ET", en: "en-US", ar: "ar-SA",
  fr: "fr-FR", es: "es-ES", pt: "pt-PT", de: "de-DE", it: "it-IT", nl: "nl-NL",
  ru: "ru-RU", uk: "uk-UA", tr: "tr-TR", fa: "fa-IR", ur: "ur-PK", hi: "hi-IN",
  bn: "bn-BD", sw: "sw-KE", so: "so-SO", zh: "zh-CN", ja: "ja-JP", ko: "ko-KR" };
let listenQueue = [];
function populateVoices() {
  const select = $("voiceSelect");
  if (!("speechSynthesis" in window)) {
    $("listenNote").textContent = "This browser has no built-in speech voices.";
    return;
  }
  const lang = SPEECH_LANGS[$("targetLanguage").value] || $("targetLanguage").value;
  const prefix = lang.split("-")[0];
  const voices = speechSynthesis.getVoices();
  const matching = voices.filter((v) => v.lang?.toLowerCase().startsWith(prefix));
  const shown = matching.length ? matching : voices;
  select.innerHTML = shown.map((v, i) =>
    `<option value="${esc(v.name)}">${esc(v.name)} (${esc(v.lang)})</option>`).join("");
  $("listenNote").textContent = matching.length
    ? `${matching.length} voice(s) for ${LANG_NAMES[$("targetLanguage").value] || lang} on this device.`
    : `No ${LANG_NAMES[$("targetLanguage").value] || lang} voice on this device — showing all voices; pronunciation may be poor.`;
}
if ("speechSynthesis" in window) {
  populateVoices();
  speechSynthesis.onvoiceschanged = populateVoices;
  $("targetLanguage").addEventListener("change", populateVoices);
}
$("listenPlayBtn").addEventListener("click", () => {
  if (!("speechSynthesis" in window) || !state.translated.length) return;
  if (speechSynthesis.paused) { speechSynthesis.resume(); }
  else {
    speechSynthesis.cancel();
    const lang = SPEECH_LANGS[$("targetLanguage").value] || $("targetLanguage").value;
    const voice = speechSynthesis.getVoices()
      .find((v) => v.name === $("voiceSelect").value);
    listenQueue = state.translated
      .filter((b) => b.type !== "image")
      .flatMap((b) => b.text.match(/[^.!?።]+[.!?።]?\s*/g) || [b.text])
      .map((t) => t.trim()).filter(Boolean);
    for (const sentence of listenQueue) {
      const utterance = new SpeechSynthesisUtterance(sentence);
      utterance.lang = lang;
      if (voice) utterance.voice = voice;
      utterance.rate = Number($("voiceRate").value) || 1;
      speechSynthesis.speak(utterance);
    }
  }
  $("listenPauseBtn").disabled = false;
  $("listenStopBtn").disabled = false;
  $("listenNote").textContent = "Playing…";
});
$("listenPauseBtn").addEventListener("click", () => {
  if (!("speechSynthesis" in window)) return;
  if (speechSynthesis.paused) { speechSynthesis.resume(); $("listenPauseBtn").textContent = "Pause"; }
  else { speechSynthesis.pause(); $("listenPauseBtn").textContent = "Resume"; }
});
$("listenStopBtn").addEventListener("click", () => {
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  $("listenPauseBtn").disabled = true;
  $("listenStopBtn").disabled = true;
  $("listenPauseBtn").textContent = "Pause";
  $("listenNote").textContent = "Stopped.";
});

/* ---------- Share / shareable HTML edition ---------- */
function standaloneHtml() {
  const title = $("docTitle").value.trim() || "Translated Book";
  const author = $("docAuthor").value.trim();
  const toc = tableOfContents(state.translated);
  const body = displayBlocks().map((block) => {
    if (block.type === "image")
      return `<figure><img src="${block.dataUrl}" alt="${esc(block.text)}"><figcaption>${esc(block.text)}</figcaption></figure>`;
    if (block.type === "heading") return `<h2>${esc(block.text)}</h2>`;
    if (block.type === "list")
      return "<ul>" + (block.items || []).map((i) => `<li>${esc(i)}</li>`).join("") + "</ul>";
    if (block.type === "quote") return `<blockquote>${esc(block.text)}</blockquote>`;
    if (block.type === "table")
      return "<table>" + (block.rows || []).map((r) =>
        "<tr>" + r.map((c) => `<td>${esc(c)}</td>`).join("") + "</tr>").join("") + "</table>";
    return `<p${block.orig ? ' class="orig"' : ""}>${esc(block.text)}</p>`;
  }).join("\n");
  return `<!doctype html><html lang="${$("targetLanguage").value}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${esc(title)}</title><style>` +
    `:root{--bg:#fdfaf2;--fg:#1c1a15;--muted:#6b6250;--accent:#b07d1e}` +
    `@media (prefers-color-scheme:dark){:root{--bg:#0b1f3a;--fg:#eef3fb;--muted:#a9bcd8;--accent:#d9a441}}` +
    `body{background:var(--bg);color:var(--fg);font-family:Georgia,serif;max-width:720px;margin:0 auto;padding:32px 20px;line-height:1.75}` +
    `h1{text-align:center}.author{text-align:center;color:var(--muted)}h2{color:var(--accent);margin-top:2em}` +
    `p{text-align:justify}.orig{color:var(--muted);font-size:.92em;border-left:3px solid var(--accent);padding-left:10px}` +
    `figure{text-align:center}img{max-width:100%}figcaption{color:var(--muted);font-size:.85em}` +
    `table{border-collapse:collapse}td{border:1px solid var(--muted);padding:6px 10px}` +
    `button{position:fixed;top:12px;right:12px;padding:8px 14px;border-radius:999px;border:1px solid var(--accent);background:transparent;color:var(--fg);cursor:pointer}` +
    `</style></head><body>` +
    `<button onclick="var r=document.documentElement.style;var d=getComputedStyle(document.body).backgroundColor==='rgb(11, 31, 58)';r.setProperty('--bg',d?'#fdfaf2':'#0b1f3a');r.setProperty('--fg',d?'#1c1a15':'#eef3fb')">Dark / Light</button>` +
    `<h1>${esc(title)}</h1>` + (author ? `<p class="author">${esc(author)}</p>` : "") +
    (toc.length > 1 ? `<h2>Contents</h2><ol>` + toc.map((e) => `<li>${esc(e.title)}</li>`).join("") + "</ol>" : "") +
    body +
    `<p class="author">Translated with TransBook AI</p></body></html>`;
}
$("shareHtmlBtn").addEventListener("click", () =>
  download(new Blob([standaloneHtml()], { type: "text/html;charset=utf-8" }),
    `${safeName()}-${$("targetLanguage").value}-share.html`));
$("shareBtn").addEventListener("click", async () => {
  const title = $("docTitle").value.trim() || "Translated Book";
  const file = new File([standaloneHtml()], `${safeName()}-share.html`, { type: "text/html" });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ title, files: [file] });
    } else if (navigator.share) {
      await navigator.share({ title, text: `${title} — translated with TransBook AI` });
    } else {
      download(file, file.name);
    }
  } catch (e) { /* user cancelled the share menu */ }
});

const SAMPLE_BOOK = `CHAPTER 1
The Beginning of the Journey

Every long journey begins with a single step, and every great book begins with a single page. The reader who opens this book has already taken that step. What follows is a story about learning, patience, and the quiet power of language.

For centuries, people have carried stories across mountains and oceans. A story written in one language could warm a home in another country, if only someone took the time to translate it faithfully. That work was slow. A translator might spend a year on a single book.

CHAPTER 2
Why Language Matters

Language is the house we live in. When a student reads science in a language she dreams in, the ideas settle deeper. When a farmer reads about new seeds in his own tongue, the harvest improves. Translation is not a luxury; it is a bridge that whole communities walk across.

Today, machines can carry the first draft across that bridge in minutes. The human reader still decides what is true and what is beautiful, but the heavy lifting of a thousand pages no longer needs a thousand days.

CHAPTER 3
The Road Ahead

Imagine a library where every book speaks every language. A child in a small town could read the same astronomy book as a child in a capital city. A nurse could study the newest medicine without waiting years for a translation.

That library is being built now, one book at a time. This sample book is small, but the same road carries a book of a hundred pages, or five hundred, or a thousand. Upload yours, choose your language, and walk across.`;

/* ---------- Init ---------- */
paintThemeButton();
paintProfile();
renderTemplates();
updateNote();
renderPreview();
drawCover();
