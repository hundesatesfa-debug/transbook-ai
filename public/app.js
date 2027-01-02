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
  fileName: "", totalPages: 0, blocks: [], chunks: [], translated: [],
  doneChunks: 0, running: false, paused: false, cancelled: false,
  previewPage: 0, reviewPage: 0, pdfDoc: null,
};
const selectedEngine = () =>
  document.querySelector('input[name="engine"]:checked')?.value || "auto";
const ENGINE_NOTES = {
  auto: "Auto uses the free engines first: Gemini if a key is set on the server, otherwise MyMemory. No card needed.",
  gemini: "Gemini is free and needs no card — the site owner adds a free key from aistudio.google.com. Daily free limit; progress is saved if you hit it.",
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
    savedAt: new Date().toISOString(),
  };
  try {
    const library = readLibrary().filter((b) => b.title !== entry.title);
    library.unshift(entry);
    localStorage.setItem(LIBRARY_KEY, JSON.stringify(library.slice(0, 10)));
  } catch (e) { /* too large for browser storage; downloads still work */ }
}
function coverColor(title) {
  let h = 0;
  for (const c of title || "") h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COVER_COLORS[h % COVER_COLORS.length];
}
function openBook(book) {
  state.translated = book.translated || [];
  state.blocks = book.translated || [];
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
  state.fileName = file.name; state.pdfDoc = null;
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
  state.fileName = file.name; state.pdfDoc = null;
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
  setBook(pagesToBlocks(pages), `${to - from + 1} pages`);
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
  state.fileName = "Pasted text";
  setBook(textToBlocks(text), "pasted text");
});
function loadSample() {
  state.fileName = "Sample book";
  if (!$("docTitle").value) $("docTitle").value = "The Sample Book";
  setBook(textToBlocks(SAMPLE_BOOK), "sample book");
}
$("sampleBtn").addEventListener("click", loadSample);
$("heroSampleBtn").addEventListener("click", loadSample);

function setBook(blocks, label) {
  const chars = blocks.reduce((sum, b) => sum + b.text.length, 0);
  if (chars < 200) {
    showError("Almost no text could be extracted. This PDF is probably scanned images — it needs OCR before translation.");
    $("bookInfo").textContent = "";
    return;
  }
  showError("");
  state.blocks = blocks;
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
  if (["gemini", "mymemory", "auto"].includes(engine)) {
    $("estimate").textContent =
      `About ${chars.toLocaleString()} characters. Free on ${engine} ` +
      `(daily free limits apply; finished parts are saved, so a big book can continue tomorrow).`;
    return;
  }
  $("estimate").textContent =
    `About ${chars.toLocaleString()} characters. At standard prices roughly ` +
    `$${estimateCost(chars, engine).toFixed(2)} on ${engine} (free tiers may cover it). ` +
    `Nothing is charged until you press Translate.`;
}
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
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(data.error || `Translation failed (HTTP ${response.status}).`);
      return data.translated_text ?? "";
    } catch (err) {
      lastError = err;
      // Auto with no server key falls back to server-side MyMemory,
      // whose shared-IP allowance is often exhausted. Retry the same
      // chunk browser-direct, on the visitor's own allowance.
      if (selectedEngine() === "auto" && /daily limit/i.test(err.message)) {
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
      JSON.stringify({ doneChunks: state.doneChunks, translated: state.translated }));
  } catch (e) { /* storage full: keep going */ }
}
function restoreProgress() {
  try {
    const saved = JSON.parse(localStorage.getItem(progressKey()) || "null");
    if (saved?.doneChunks > 0 && saved.doneChunks <= state.chunks.length &&
        state.doneChunks === 0) {
      state.doneChunks = saved.doneChunks;
      state.translated = saved.translated || [];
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
function bookPages() {
  const s = layoutSettings();
  return paginate(state.translated, {
    charsPerPage: s.charsPerPage,
    headingStartsPage: ["classic", "novel", "custom"].includes(s.template),
  });
}
function blockElement(block) {
  if (block.type === "list") {
    const ul = document.createElement("ul");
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
  for (const id of ["pdfBtn","downloadTxtBtn","downloadHtmlBtn","downloadDocxBtn","downloadEpubBtn"])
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
  const body = state.translated.map((b) => b.text).join("\n\n");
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
  for (const block of state.translated) {
    if (block.type === "heading") html += `<h2 class="chapter">${esc(block.text)}</h2>`;
    else if (block.type === "list")
      html += "<ul>" + (block.items || []).map((i) => `<li>${esc(i)}</li>`).join("") + "</ul>";
    else if (block.type === "quote") html += `<blockquote>${esc(block.text)}</blockquote>`;
    else if (block.type === "table")
      html += "<table>" + (block.rows || []).map((r) =>
        "<tr>" + r.map((c) => `<td>${esc(c)}</td>`).join("") + "</tr>").join("") + "</table>";
    else html += `<p>${esc(block.text)}</p>`;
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
    for (const block of state.translated) {
      if (block.type === "heading") body += para(block.text, "Heading1");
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
    for (const block of state.translated) {
      if (block.type === "heading" && chapters[chapters.length - 1].blocks.length)
        chapters.push({ title: block.text, blocks: [block] });
      else chapters[chapters.length - 1].blocks.push(block);
    }
    const chapterXhtml = (chapter) =>
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${xmlEsc(chapter.title)}</title></head><body>` +
      chapter.blocks.map((block) => {
        if (block.type === "heading") return `<h2>${xmlEsc(block.text)}</h2>`;
        if (block.type === "list")
          return "<ul>" + (block.items || []).map((i) => `<li>${xmlEsc(i)}</li>`).join("") + "</ul>";
        if (block.type === "quote") return `<blockquote>${xmlEsc(block.text)}</blockquote>`;
        if (block.type === "table")
          return "<table>" + (block.rows || []).map((r) =>
            "<tr>" + r.map((c) => `<td>${xmlEsc(c)}</td>`).join("") + "</tr>").join("") + "</table>";
        return `<p>${xmlEsc(block.text)}</p>`;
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
