# BrainCache

An infinite-canvas knowledge workspace. Open PDFs on a canvas, turn on **Notes Mode**, click where a passage starts and **Shift-click** where it ends — the exact text is captured as a note with its source and page, saved locally, and synced to Notion in the background.

## Run

```bash
npm install
npm run dev        # no sign-in locally; web on http://localhost:5173, local API on 127.0.0.1:8787
```

`npm run check` typechecks, tests and builds. `node scripts/make-test-pdf.mjs` regenerates the text-layer test PDF in `test-fixtures/`.

## Deploy (Cloudflare)

One Worker serves the built app and `/api` on the free Workers plan.

### Accounts

- **Google sign-in** is how everyone gets in. Each account has its own Notion connection, AI keys and browser data.
- `ALLOWED_EMAILS` lists who has an account; the first address is the **owner**. Add `*` to let any verified Google account sign up (publish the OAuth consent screen too).
- `APP_PASSWORD` is an optional backup for the owner only. Ten wrong attempts from one IP lock it for 15 minutes.
- Sessions last 30 days. The sidebar has **Sign out** and **Everywhere**. Removing an email ends its access at once.
- AI keys set as Worker secrets are used for the owner only; everyone else adds their own under **Settings → AI**.
- Stored Notion secrets and AI keys are encrypted with `DATA_KEY`. Changing it makes them unreadable, so users would reconnect.

### First deploy

1. `npx wrangler login`
2. In Google Cloud Console, create an OAuth client (Web application) with the redirect URI `https://<your-worker>/auth/google/callback`.
3. Set each secret with `npx wrangler secret put NAME`: `SESSION_SECRET` and `DATA_KEY` (long random strings), `ALLOWED_EMAILS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and optionally `APP_PASSWORD`.
4. `npm run deploy` — typechecks, tests, builds, deploys, then checks the live site. For another address, set `SMOKE_URL`.

### Continuous deployment

`.github/workflows/ci.yml` checks every push and pull request. To deploy `main` automatically, add a Cloudflare API token (template *Edit Cloudflare Workers*) as the repository secret `CLOUDFLARE_API_TOKEN`.

### Operating it

- Health: `GET /healthz`
- Logs: `npx wrangler tail`
- Undo a bad release: `npx wrangler rollback`

To try the Worker locally, copy `.dev.vars.example` to `.dev.vars` and run `npm run preview:cf`.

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
server/          Hono API: holds each user's secrets and proxies Notion and AI APIs
  app.ts         the API: per-request user context, errors, routes
  routes/        notion, youtube, ai
  services/      Notion, YouTube, Gemini and text-model clients
  auth/          Google and owner-password sign-in, sessions, sign-in page
  storage/       store interface and the encrypted per-user view of it
  runtime/       node.ts (local dev) and worker.ts (Cloudflare)
test/            end-to-end tests of the Worker (npm test)
```

- **New object types** (YouTube, web): add an entry to `canvas/registry.ts`.
- **New capture sources**: implement `CaptureAdapter` in the viewer; Notes Mode and the capture engine are source-agnostic. Provenance is the tagged `Locator` union in `knowledge/models.ts`.
- **New sync destinations** (Obsidian, files): implement `ExternalKnowledgeProvider` and register it in `sync/syncService.ts`.
