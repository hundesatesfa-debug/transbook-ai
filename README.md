# TransBook AI — website

Translate a whole book, design it, and download it.

Upload a PDF, DOCX or text book (100 to 1000 pages), or paste text.
Choose the language and engine, translate part by part with progress,
pause and resume, review the translation side by side, pick an interior
template (Classic / Modern / Academic / Novel / Custom), design the
cover, and download **PDF, DOCX, EPUB**, .txt or .html.

The site has 12 screens: landing, sign-in (a local profile on this
device only — not a public account), dashboard, My Books library,
new book upload, book analysis, translation workspace, review editor,
template gallery, interior designer, live page preview, and Cover
Studio. Dark navy mode and white/light mode, with a toggle that
remembers your choice. Works on phone and desktop.

**Free, no card:** Gemini (free key from Google AI Studio) is the
default engine, and MyMemory works with no key at all. Microsoft,
Google Cloud and Amazon are also wired in, but they need a card even
for free tiers — add them later if you get one.

Quality tools: test one page side by side across up to 3 of your own
API keys plus the site Auto engine before translating the whole book;
add a glossary/style rules box that is sent with every request; turn
on the revision pass and the AI re-reads and fixes its own translation
(doubles requests). You can also translate selected chapters only,
watch a usage + rough-cost counter, keep images from the original PDF
in the preview/HTML editions, download a bilingual edition (original +
translation), listen to the book with your device's voices, share via
your device's share menu, or download a standalone shareable HTML
edition. Scanned PDFs can be read with in-browser OCR (Tesseract.js,
loaded on click; English/Amharic; capped at 300 pages per run).

Honest limits: MOBI is not generated; EPUB covers e-readers and
converts easily. Free engines have daily limits; finished parts are
saved, so a big book can continue the next day. Original images are
embedded in preview/PDF/HTML/share editions; DOCX/EPUB carry a caption
placeholder instead. No hosted share link is created — the HTML
edition is a file you send or host yourself.

## Run it on your computer

You need Node.js 18 or newer. No packages to install.

```bash
cd transbook-ai-website
npm start
```

Open http://localhost:3000 — it works immediately: Auto falls back to
free, keyless MyMemory.

For better free translation, add a Gemini key first (free, no card,
from https://aistudio.google.com → Get API key → Create API key):

```bash
export GEMINI_API_KEY=your-key-here
npm start
```

Run the tests (offline, no keys needed):

```bash
npm test
```

## Put it on GitHub

1. Unzip `transbook-ai-website.zip`.
2. On github.com, create a new empty repository (for example
   `transbook-ai`). Do not add a README there.
3. Upload everything **inside** the `transbook-ai-website` folder to
   that repository (GitHub → Add file → Upload files), or push with git:

```bash
cd transbook-ai-website
git init
git add .
git commit -m "TransBook AI website"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/transbook-ai.git
git push -u origin main
```

Never upload your real API key. Keys go in Vercel settings only
(next step). `.env.example` shows the variable names with no real keys.

## Put it online with Vercel (free)

1. Go to https://vercel.com and sign in with GitHub.
2. Click **Add New → Project**, choose your `transbook-ai` repository,
   and click **Import**. Do not change any settings.
3. Click **Deploy**. After about a minute your site is live.
4. Add your free Gemini key: Vercel → your project → **Settings →
   Environment Variables** → add `GEMINI_API_KEY` with your key from
   https://aistudio.google.com (free, no card) → **Save**.
5. Redeploy so the key takes effect: **Deployments → ⋯ → Redeploy**.

That is all. MyMemory already works with no key, so the site
translates even before step 4 — Gemini just gives better quality and
a bigger free daily limit. MyMemory runs straight from the visitor's
browser, not through your server: its free allowance (about 5,000
characters/day) is counted per IP address, so server routing would
make every visitor share the hosting platform's already-used-up
allowance, while browser-direct gives each visitor their own.

Optional but recommended: also add `TRANSLATE_ACCESS_CODE` in Vercel
environment variables, set to a code only your users know. Without
it, anyone who finds your site can spend your free daily limits.
Visitors enter the code under "Access code" on the analysis screen.

## How it works

```
public/            the website (index.html, styles.css, app.js, book.js)
api/translate.js   serverless endpoint for Vercel: POST /api/translate
lib/translation.mjs  black-box translate(text, target_language, engine)
lib/handler.mjs    shared request validation for the endpoint
server.mjs         local dev server (no dependencies)
```

The book file never leaves the visitor's device. The browser extracts
the text, splits it into parts, and sends each part to
`POST /api/translate` with `{text, target_language, engine,
source_language}`. It receives `{translated_text}` — plain text only.
Translation always happens before formatting, templates and PDF.
API keys live in server environment variables and never reach the
browser. Saved books, progress and the local profile live in the
visitor's browser storage.

Engines: `auto` (Gemini if a key is set, otherwise MyMemory),
`gemini`, `mymemory`, `microsoft`, `google`, `amazon`. A missing or
invalid engine defaults to Microsoft inside the translation module.
Source language is auto-detected by every engine except MyMemory,
which uses the "Translate from" selector (default English). Amharic
and Afan Oromo work on Gemini, MyMemory, Microsoft and Google;
Amazon Translate does not offer Afan Oromo/Tigrinya (the page warns).

Note: Gemini's free tier may use submitted text to improve Google's
models; avoid it for private documents.
