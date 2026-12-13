# BrainCache

An infinite-canvas knowledge workspace. Open PDFs on a canvas, turn on **Notes Mode**, click where a passage starts and **Shift-click** where it ends — the exact text is captured as a note with its source and page, saved locally, and synced to Notion in the background.

## Run

```bash
npm install
npm run dev        # web on http://localhost:5173, local API on 127.0.0.1:8787
```

`npm run typecheck` and `npm run build` check the app and server. `node scripts/make-test-pdf.mjs` regenerates the text-layer test PDF in `test-fixtures/`.

## Deploy (Cloudflare)

One Worker serves the built app and `/api`, on the free Workers plan. Everything sits behind a password sign-in page. The password is the Worker secret `APP_PASSWORD`, and signing in sets a 30-day session cookie. Changing the password signs out every device, and 10 wrong attempts from one IP lock that IP out for 15 minutes. The site serves no one until a password is set. The Notion secret and AI keys are stored in Workers KV.

1. `npx wrangler login`
2. `npx wrangler secret put APP_PASSWORD`, then type a long password.
3. `npm run deploy`. This builds, creates the KV namespace on the first run and deploys.
4. Optional: add AI keys as secrets with `npx wrangler secret put GEMINI_API_KEY` (the same names as `.env.example`), or set them in the app under **Settings → AI**.

To sign out, open `/logout`.

Test the Worker locally with `cp .dev.vars.example .dev.vars` and `npm run preview:cf`. The local password is in `.dev.vars`.

Note: YouTube sometimes blocks transcript requests from cloud IP ranges. When that happens, the app falls back to a Gemini transcript (if a key is set) or to manual import.

## Using it

| Action | How |
| --- | --- |
| Add a PDF | **+ PDF**, or drop PDF files on the canvas |
| Pan | Drag empty canvas, scroll wheel, middle-drag, or Space+drag |
| Zoom | Ctrl/⌘ + wheel, trackpad pinch, or the toolbar |
| Move / resize | Drag a window's header / bottom-right corner |
| Zoom a full-screen PDF | The **− / +** bar at the top right, Ctrl + wheel, Ctrl **+ / − / 0**, or **Fit Width** |
| Capture | **N** (or Notes Mode), click passage start, **Shift-click** its end |
| Store a moment | In a maximized YouTube window, press **Store moment** |
| Save a selection | Select transcript text, then **Save selection** |
| Back to source | Click the source chip on a captured note |
| Organize | **Organize** — groups each source with its notes, no overlaps |

## AI (optional)

Copy `.env.example` to `.env` and fill in one provider. The server loads `.env.local` first, then `.env`; real environment variables win.

- `GEMINI_API_KEY` (and optionally `GEMINI_MODEL`) analyzes the YouTube video directly. This is preferred when set.
- `BRAINCACHE_AI_API_KEY` and `BRAINCACHE_AI_MODEL` use an OpenAI-compatible chat endpoint for transcript summaries and reflection. Set `BRAINCACHE_AI_BASE_URL` for another provider.

Keys stay on the local server and never reach the browser. Without a key, the Summary tab falls back to a deterministic extractive summary built from the transcript, clearly labeled as extractive.

## Notion

1. Create an internal integration at notion.so/profile/integrations and copy its secret.
2. Share the target database with the integration (••• → Connections).
3. In BrainCache: **Connect Notion** → paste the secret → pick the database. Missing `Source`, `Page`, `Captured` and `Capture ID` properties are added.

The secret is stored only by the server: locally in `server/.data/` (git-ignored), and in Workers KV when deployed. Captures never wait for Notion: they're saved locally first and pushed by a persistent, rate-limited outbox with backoff and duplicate protection.

Captures are routed by source type: PDF captures go to the **PDF / Books** destination (BooksOP), and YouTube captures go to the **Videos / YouTube** destination (VideosOP). Choose both in the Notion panel. The panel can dry-run and migrate YouTube pages that were previously created in BooksOP; migration copies blocks, verifies them, updates local sync references, and only archives the old pages when you ask.

## Architecture

```
src/
  canvas/        camera, pan/zoom, object frames (drag/resize), object-type registry, drag perf mode
  sources/pdf/   PDF.js loading/cache, virtualized pages, text layer, exact-text selection
  capture/       Notes Mode state machine, CaptureAdapter interface, capture engine
  knowledge/     domain models + IndexedDB (Dexie) — the source of truth
  sync/          ExternalKnowledgeProvider interface, outbox SyncService, providers/notion
  layout/        Organize: pure deterministic layout function
  objects/       note object view
  ui/            toolbar, Notion panel, FPS meter
server/          Hono API: holds the Notion secret and proxies Notion's API
  app.ts         routes, shared by both runtimes
  index.ts       local Node server (secrets in server/.data/, localhost only)
  worker.ts      Cloudflare Worker (secrets in KV, password sign-in in auth.ts)
```

- **New object types** (YouTube, web): add an entry to `canvas/registry.ts`.
- **New capture sources**: implement `CaptureAdapter` in the viewer; Notes Mode and the capture engine are source-agnostic. Provenance is the tagged `Locator` union in `knowledge/models.ts`.
- **New sync destinations** (Obsidian, files): implement `ExternalKnowledgeProvider` and register it in `sync/syncService.ts`.
