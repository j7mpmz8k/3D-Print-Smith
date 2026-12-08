# 3DPrintSmith

**3DPrintSmith** turns photos, sketches, and plain-English descriptions into 3D-printable STL files — no CAD software required.

> CS 2610 Final Project · Author: **Jacob Cardon** (solo)

---

## 1. Project Overview & Target Audience

Going from an idea to a printable file today usually means learning CAD software. 3DPrintSmith lets you skip that. It targets hobbyists with 3D printers who don't know CAD — people who want to make custom parts, gifts (photo lithophanes), and remix other users' designs.

What you can do with 3DPrintSmith:

- **Quick-start workflows** — jump straight into **Import CAD / STL** (16 formats), **Photo Lithophane**, or **Browse Explore** from the dashboard Quick Start bar, or create a new blank project in one click.
- **Photo → lithophane without AI** — upload a photo, clean it up in a non-destructive 2D image editor (Magic-Wand **Bg Remove**, Black/White **Draw** brush, Eraser, Crop, Brightness/Contrast, Grayscale, Invert), and generate **Flat Plate**, **Curved Arc (`60°–240°`)**, or **360° Cylinder** lithophanes with **Backlit** preview mode. No API key needed.
- **Dual-mode AI studio — Parametric CAD (OpenSCAD LLM) + Organic 3D Mesh (3D Diffusion):**
  - **Parametric CAD (OpenSCAD LLM):** describe a part, attach a sketch, or paint directly on the 3D model with the multi-color **3D Laser Pointer** (`Red`, `Green`, `Blue`, `Yellow`) to send an annotated viewport snapshot and exact millimeter coordinates to any OpenAI-compatible LLM (with offline `BOSL2` & `MCAD` library support).
  - **Organic 3D Mesh (3D Diffusion):** switch to the **Organic 3D** tab in the AI Prompt panel to generate sculpted figurines, characters, and organic meshes from a text prompt and/or reference image via **Meshy API**, **Tripo3D API**, or **Self-Hosted Hunyuan3D** — automatically converting to binary STL, storing in **CAD Files**, and wrapping with a customizable `scale_factor` in OpenSCAD.
- **In-browser 3D preview, editing, printability & multi-format export** — OpenSCAD compiles client-side in a Web Worker via `@lofcz/openscad-wasm` (with **MCAD**, **BOSL2**, bundled fonts, and a live **Compile Timer + Cancel / Recompile**), paired with a **Full OpenSCAD Customizer** (`number`, `string`, `boolean`, `enum`), **Quick `3D Edit`** tools (`Rotate 90°`, `Mirror`, `Scale`, `Plane Cut`, `Delete Object`, `Lay Flat`, `Drop to Bed`, `Resize (mm)`, `Drill Hole` `M3`/`M4`/`M5`, `Text Stamp` emboss/deboss), **Watertight / Open Edges**, **Overhangs (`>45°`)**, and **Floating part** checks (with inline **`Fix with AI`** buttons), **Z Cross-Section (`Section`)**, **Camera Snap Views** (`Top`/`Front`/`Side`/`Iso`), **3D Ruler (`Measure`)**, and 1-click **STL / 3MF / OBJ / GLB** downloads.
- **Multi-format CAD upload & 1-click STL conversion** — upload 16 CAD, 3D mesh, 2D vector, and OpenSCAD formats (`.step`/`.stp`, `.iges`/`.igs`, `.brep`, `.stl`, `.obj`, `.ply`, `.3mf`, `.glb`/`.gltf`, `.amf`, `.dae`, `.off`, `.svg`, `.dxf`, `.scad`), convert to normalized binary `.stl` in one click in the browser, or import into OpenSCAD for AI-assisted CSG modifications.
- **Non-destructive version timeline, Diff & Explore / Remix** — every change is saved as an immutable version you can inspect, **Compare** side-by-side (`VersionDiffModal`), or restore; publish projects to the Explore gallery and remix anyone's public project into your own account (with origin attribution).

---

## 2. Core Features Implemented

**Accounts & projects**

- Sign up, log in, log out (bcrypt-hashed passwords, Postgres-backed session cookies, sliding-window auth/write/AI rate limits, CSRF protection)
- Projects dashboard: create and delete projects, plus the **Quick Start Bar** (*Import CAD / STL* opening directly to the **CAD Files** tab, *Photo Lithophane*, and *Browse Explore*)
- Project header: rename, edit the project description, and toggle private/public visibility
- Private projects return `404` (never `403`) to non-owners, so existence is never leaked

**Geometry & editing**

- Photo → lithophane/heightmap generated without AI: **Flat Plate** (OpenSCAD `surface()` code) plus **Curved Arc (`60°–240°`)** and **360° Cylinder** watertight binary STL meshes
- Lightweight, non-destructive 2D image editor: Magic-Wand **Bg Remove** (tolerance slider) and **Draw** brush (black/white swatches) alongside Eraser, Undo, Crop (with **Cancel Crop**, Crop toggle-off, and `Esc` crop cancel), Brightness/Contrast, Grayscale, and Invert
- Manual OpenSCAD code editor (CodeMirror, `Ctrl+S` save shortcut) with **Full OpenSCAD Customizer** (`number`, `string`, `boolean`, and `enum` controls + `Reset defaults` — also unlocked on public projects for "Customize & Download")
- **Offline OpenSCAD Standard Libraries:** pre-installed **MCAD** (`@lofcz/openscad-wasm/mcad`), **BOSL2** (56 modules in `/libraries/bosl2.zip` + BSD-2-Clause `LICENSE`), and bundled fonts (`@lofcz/openscad-wasm/fonts` for `text()`) loaded lazily in the worker
- **Quick `3D Edit` Tools:** Rotate 90° (`X`/`Y`/`Z`), Mirror (`X`/`Y`/`Z`), Scale, **Plane Cut** (with live translucent Z cutting plane), connected-island **Delete Object**, **Lay Flat** (click any face to orient onto the bed), **Drop to Bed**, **Resize (mm)**, **Drill Hole** (`M3`/`M4`/`M5`/custom click-on-mesh), and **Text Stamp** (`Emboss`/`Deboss`) — all hoisting top-level `include`/`use` directives and Customizer parameters
- Image derivation lineage & cleanup: edits of an image are tracked via `derived_from_image_id`, and owners can delete unused images (`409 Conflict` if still referenced by a saved version)

**Multi-format CAD upload & STL conversion (16 supported formats)**

- **B-Rep CAD (converted to binary STL in-browser via OpenCASCADE WASM `occt-import-js`):** `.step`, `.stp`, `.iges`, `.igs`, `.brep`
- **3D Meshes (converted to binary STL in-browser via Three.js):** `.stl` (binary & ASCII), `.obj`, `.ply`, `.3mf`, `.glb`, `.gltf`, `.amf`, `.dae` (Collada)
- **Native OpenSCAD 3D, 2D & Source:** `.off`, `.svg` (2D vector extrusion with configurable height & DPI), `.dxf` (2D CAD extrusion), `.scad` (direct OpenSCAD source import)
- **1-click browser CAD-to-STL converter (`Download STL`):** Convert any B-Rep CAD or 3D mesh file directly to a normalized binary `.stl` in the browser (no server round-trip required for download-only conversion), with optional unit scaling (`mm`, `in → mm`, `m → mm`), `Y-up → Z-up` rotation, and **Center on build plate** alignment
- **Save, Thumbnail & Manage (`CAD Files`):** Store converted CAD assets (`cad_<id>.<ext>`) on the project with automatic 160×120 studio PNG thumbnails (falling back to referencing version thumbnails), **`In model`** badges for assets referenced in the active OpenSCAD code, owner-only **Delete** (blocked with `409 Conflict` while referenced by a saved version), or 1-click import into a `cad_import` OpenSCAD version (including `linear_extrude()` wrappers for `.svg`/`.dxf` and direct UTF-8 import for `.scad`)

**AI integration (Dual-Mode Studio)**

- **Parametric CAD (OpenSCAD LLM):**
  - Text prompt and/or sketch image → OpenSCAD code; reference and geometry image attachment roles
  - **Multi-Color 3D Laser Pointer (`Red`, `Green`, `Blue`, `Yellow`):** Paint directly on the 3D model to send both an annotated 3D viewport snapshot and exact raycasted native OpenSCAD millimeter coordinates per color — plus an optional **Include current 3D view** toggle and branch-aware ancestor prompt history (skipping rolled-back versions)
  - **AI-assisted CAD modifications:** Attach uploaded `cad_<id>.<ext>` assets (with 40×40 preview thumbnails, `In model` badges, exact millimeter bounding boxes, `sizeX × sizeY × sizeZ`, and triangle counts) so the AI can perform Manifold CSG edits around existing CAD geometry via `import("cad_<id>.<ext>")`, while automatically preserving active `geometry` images from the latest version and forbidding `hull()`/`minkowski()` mesh-repair shortcuts
  - Per-user LLM settings: base URL, model, and API key (encrypted at rest, never sent to the client), with **Gemini (Free Key)**, **Venice AI**, and **Local Strata** quick-fill presets (and compatible with any OpenAI-compatible endpoint such as Ollama)
  - Live **Load Available Models** picker (`GET /api/settings/ai/models` with automatic **`Vision`** badges, remaining usable even while browsing or changing models before saving), Test Connection button, request/token logging (`ai_requests` table), and **Usage & Token History** card (`GET /api/settings/ai/usage?kind=llm|mesh`) with an **OpenSCAD LLM** | **Organic 3D** toggle and **Avg Latency** summary
- **Organic 3D Mesh (3D Diffusion):**
  - Kept-mounted **Parametric CAD** and **Organic 3D** tabs inside `PromptPanel` preserve draft prompts, selections, and active jobs while switching modes (while locking concurrent generation across both modes), with an explicit **Text-to-3D** | **Image-to-3D** mode toggle and harmonized attachment cards
  - **BYOK Text-to-3D & Image-to-3D** via **Meshy API** (`https://api.meshy.ai`), **Tripo3D API** (`https://api.tripo3d.ai`), or **Self-Hosted Hunyuan3D** (`http://localhost:8085`), configured separately in `/settings` with AES-256-GCM encrypted keys and provider connection tests (Image-to-3D filenames derive `<slug>-3d.stl`/`.glb` from the reference image)
  - Remote GLB outputs from Meshy/Tripo3D are validated (glTF 2.0 header + size caps), converted in-browser to binary STL (`Y-up → Z-up`, centered on the build plate), stored in **CAD Files**, and wrapped with a customizable `scale_factor` in OpenSCAD; self-hosted Hunyuan3D returns binary STL directly, validated and saved server-side into `cad_assets` and a new project version; attempts are logged with `request_kind = 'mesh'` (redacted errors, zero raw prompt or image bytes persisted)

**3D preview, printability, export & workshop UX**

- In-browser STL compilation with `@lofcz/openscad-wasm` in a Web Worker (Manifold backend) with live **Compile Timer + Cancel + Recompile**
- Interactive Three.js preview (`@react-three/fiber` + `@react-three/drei`) with **Camera Snap Views** (`Top`/`Front`/`Side`/`Iso`), **Z Cross-Section (`Section`)** clipping slider, **Backlit** lithophane preview mode, `Wireframe` (`W`), `Reset View` (`F`), millimeter bounding-box readout (with a 220×220 mm build-plate warning), and **Multi-Format 3D Export** (**STL**, **3MF**, **OBJ**, and **GLB**)
- **Printability & Measurement Tools:** **Watertight / Open Edges** topology badge, **Overhangs (`>45°`)** orange face highlighter, automatic **Floating part** warning — plus inline **`Fix with AI`** buttons (passing a clean viewport snapshot and referenced CAD IDs; `Open edges` **`Fix with AI`** is suppressed with an explanatory tooltip when importing `.stl`/`.off` meshes) alongside compile-error `Fix with AI` — and **3D Ruler (`Measure`, `M`)** point-to-point millimeter distance + `ΔX / ΔY / ΔZ` tool
- **Workshop Polish & Accessibility:** **Dark / Light Theme** toggle in the navbar, **Version Code Diff (`Compare`)** modal, `from vN` branch badge, selectable/expandable **`Show full prompt`** & 1-click **`Copy prompt`** in the version timeline, 1-click **`Copy`** on error banners, workspace-wide file drag-and-drop, keyboard shortcuts (`F`, `W`, `M`, `Ctrl+S`, `Esc`), 1-click Copy Code, automatic version & CAD thumbnails, and WCAG 2.1 AA contrast & modal focus trapping

**Versioning & sharing**

- Version timeline per project (view any version, **Compare** code against latest, restore as a new version)
- Explore gallery with search and pagination over public projects (`npm run seed` adds 3 sample public projects)
- Public read-only project view (with live **Customize & Download** support), publish/unpublish toggle
- Remix copies a public project into your account, rewrites `img_<id>.png` and `cad_<id>.<ext>` references (cloning both images and CAD assets), and tracks origin — with graceful "Remixed from a deleted project" attribution when the original is unpublished/deleted

**Out of scope (intentionally not implemented):** likes/favorites, automatic unprompted compile-error retry loop (1-click manual **`Fix with AI`** for compile errors, open edges, and floating parts is implemented).

---

## 3. Architecture & Tech Stack

**Frontend — React SPA (Vite, TypeScript, strict mode)**

- React 18 + React Router 6 + Vite 6
- Three.js + `@react-three/fiber` / `@react-three/drei` for 3D preview, canvas thumbnail capture, raycasted 3D Laser Pointer / 3D Ruler / Lay Flat / Drill Hole / Delete Object picking, and in-browser mesh conversion & multi-format export (`STLLoader`/`STLExporter`, `OBJLoader`/`OBJExporter`, `GLTFLoader`/`GLTFExporter`, `PLYLoader`, `3MFLoader`, `AMFLoader`, `ColladaLoader`, plus `fflate` for `.3mf` & `bosl2.zip`)
- CodeMirror (`@uiw/react-codemirror`) for the OpenSCAD editor
- `@lofcz/openscad-wasm` runs in a dedicated Web Worker (`client/src/workers/openscadWorker.ts`) with lazy offline `MCAD`, `BOSL2` (`/libraries/bosl2.zip`), and `fonts` mounting, plus idle termination & periodic recycling
- `occt-import-js` (OpenCASCADE WASM) runs lazily in a dedicated Web Worker (`client/src/workers/occtImportWorker.ts`, terminated on settle) to tessellate B-Rep CAD files (`.step`/`.stp`, `.iges`/`.igs`, `.brep`) into binary STL in the browser
- Layered MVVM-style structure: `api/` & `lib/` (zero React; includes `cadConverter.ts` facade + submodules, `cadThumbnail.ts`, `openScadRenderer.ts`, `scadLibraries.ts`, `printabilityCheck.ts`, `meshExporter.ts`, `meshIslands.ts`, `stlPrintStats.ts`, `scadParams.ts`, `scadTransforms.ts`, `curvedLithophane.ts`, `lithophaneGenerator.ts`, `lineDiff.ts`, and `laserUtils.ts`) → `contexts/` & `hooks/` → `components/` → `pages/`

**Backend — Express JSON API (TypeScript, layered MVC)**

- `routes/` → `controllers/` → `models/` & `services/`; models own parameterized SQL + `storageQuotas.ts` (250 MB per-user `bytea` quota) + `textValidation.ts` + `aiSettingsValidation.ts` + `MeshAiSettingsModel`; services own crypto, SSRF DNS-pinning (`urlSafety.ts`), `AiService` facade (+ submodules), `MeshAiService` (+ `meshAiProviders.ts`, `meshAiHttp.ts`), `ScadParser`, `imageHeader`, and `cadValidation`
- PostgreSQL via raw `pg` pool (`server/db.ts` with connection/idle/statement timeouts and `'error'` listener) — no ORM; all app state lives in Postgres
- `express-session` + `connect-pg-simple` for server-side sessions; `bcrypt` for password hashing; Fetch Metadata + Origin `csrfGuard`; sliding-window `RateLimiter`
- AES-256-GCM encryption of per-user LLM and 3D mesh AI API keys (`CryptoService`), decrypted only inside an active request; all upstream AI/mesh requests originate server-side via SSRF-checked `createPinnedSafeFetch` (with remote-to-loopback download pivot protection)

**Asset endpoints & binary asset exception:** Images and CAD assets are managed via `GET/POST /api/projects/:projectId/images`, `GET/DELETE /api/images/:imageId`, `GET/POST /api/projects/:projectId/cad-assets`, `GET/DELETE /api/cad-assets/:cadAssetId`, and `GET/PUT /api/cad-assets/:cadAssetId/thumbnail`. The API is JSON-only except for four raw-byte GET routes — `GET /api/images/:imageId`, `GET /api/versions/:versionId/thumbnail`, `GET /api/cad-assets/:cadAssetId` (`Content-Type: application/octet-stream`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`), and `GET /api/cad-assets/:cadAssetId/thumbnail` (`Content-Type: image/png`, `X-Content-Type-Options: nosniff`). Every other endpoint, including uploads and all error responses, returns JSON.

**Database schema** (`server/migrations/001_init.sql`–`009_ai_request_kind.sql`): `users`, `user_ai_settings`, `user_mesh_ai_settings`, `projects`, `versions` (self-referencing `parent_version_id` tree, including `cad_import` source), `images` (with `derived_from_image_id`), `version_images` (PK `(version_id, image_id, role)`), `cad_assets` (with `thumbnail bytea` in `008_cad_asset_thumbnails.sql`), `version_cad_assets` (with deferred asset FKs in `004_defer_asset_fks.sql`), plus the `session` table and `ai_requests` log (with `prompt_tokens` / `completion_tokens` in `005_ai_usage_tokens.sql`, redundant index cleanup in `006_drop_duplicate_indexes.sql`, organic 3D mesh provider settings in `007_mesh_ai_settings.sql`, and `request_kind` `'llm' | 'mesh'` + composite index in `009_ai_request_kind.sql`).

---

## 4. Prerequisites

- **Node.js 22+**
- **PostgreSQL** running locally (that's the only non-npm dependency)

That's it — **no Docker**, no system OpenSCAD or OpenCASCADE binary (compilation and B-Rep CAD tessellation both happen in the browser via WASM), and no native image-processing libraries (image editing/downscaling is done with the browser Canvas API).

---

## 5. Fresh Setup & Running Locally

From a fresh extraction of the submission zip:

### Step 1 — Create your `.env`

```bash
cp .env.example .env
```

Then edit `.env`:

- **`DATABASE_URL`** — point it at your local Postgres, e.g. `postgres://postgres:postgres@localhost:5432/printsmith`.
- **`TEST_DATABASE_URL`** — optional; a separate database (e.g. `printsmith_test`) used by both `npm test` and `npm run test:e2e`. It must differ from `DATABASE_URL` (the test suite refuses to run against the same DB).
- **`SESSION_SECRET`** — generate a long random string:

  ```bash
  node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
  ```

- **`ENCRYPTION_KEY`** — a 64-character hex string (32 bytes) used for AES-256-GCM encryption of stored AI API keys:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

- `PORT` (default `3000`) and `AI_TIMEOUT_MS` (default `180000`) have sensible defaults and can be left as-is.

### Step 2 — Install dependencies

```bash
npm install
```

### Step 3 — Migrate the database

```bash
npm run migrate
```

Auto-creates the `printsmith` database if it doesn't exist and applies all pending SQL migrations in `server/migrations/`.

### Step 4 — Seed sample data (optional)

```bash
npm run seed
```

Creates a **demo user** — username: `demo`, password: `demo-password-123` — and 3 public sample projects: **Mountain Sunset Lithophane**, **Adjustable Phone Stand**, and **Snap-Fit Storage Box**. Useful for exercising Explore and Remix immediately. No AI key required.

### Step 5 — Run the app (two terminals)

```bash
npm run server-dev    # Express API on http://localhost:3000
npm run client-dev    # Vite dev server on http://localhost:5173
```

Open **http://localhost:5173** and sign up (or log in as `demo`). The Vite dev server proxies `/api` requests to the Express server on port 3000.

### Hosting / Production Notes

For deploying behind HTTPS / a reverse proxy (optional — not needed for local grading):

1. Build the production SPA and start the standalone Express server (which serves `dist/` with a WASM-aware CSP `'wasm-unsafe-eval'` and `Cache-Control: no-store` on `/api/*` and private assets):
   ```bash
   npm run build
   npm start       # runs NODE_ENV=production tsx --env-file-if-exists=.env server/index.ts
   ```
2. Set production environment variables in `.env` (see `.env.example`):
   - `NODE_ENV=production`
   - `SESSION_SECRET` — **required ≥ 32 characters** and not the example placeholder
   - `TRUST_PROXY=1` — reverse-proxy hop count so secure cookies and IP rate limits see client IPs
   - `ALLOW_LOCAL_AI_URLS=false` — blocks `localhost` / `127.0.0.1` / `[::1]` AI endpoints (defaults to blocked when `NODE_ENV=production`)
   - `APP_ORIGIN=https://your-domain.example` — canonical public origin for CSRF `Origin`/`Referer` verification
   - `DEMO_USER_PASSWORD` — optional custom password (≥ 12 chars) if running `npm run seed` in production (otherwise a random password is generated)

---

## 6. AI Provider Setup

> **You do not need an API key to use most of 3DPrintSmith.** Lithophanes, the image editor, manual OpenSCAD editing, 3D preview, STL download, Explore, and Remix all work completely offline from any LLM. AI generation is the only feature that requires a configured provider.

### Option A — Free Gemini API Key (recommended for graders)

1. Go to **Google AI Studio**: https://aistudio.google.com and sign in with a Google account.
2. Click **Get API key** → **Create API key** and copy the key (it's free).
3. In 3DPrintSmith, open **/settings** (Settings page from the navbar).
4. Click the **'Gemini (Free Key)' quick-fill preset** — it fills in:
   - Base URL: `https://generativelanguage.googleapis.com/v1beta/openai`
   - Model: `gemini-2.5-flash`
5. Paste your API key into the API key field.
6. Click **Save Settings**, then **Test Connection** — you should see an OK result with the model name and latency.

### Option B — Venice AI

1. In 3DPrintSmith, open **/settings** and click the **'Venice AI' quick-fill preset** — it fills in:
   - Base URL: `https://api.venice.ai/api/v1`
   - Default model: `qwen3-vl-235b-a22b`
2. Paste your Venice API key, click **Save Settings**, then click **Load Available Models** (`GET /api/settings/ai/models`) to browse and filter your key's models — vision-capable models are automatically tagged with a **`Vision`** badge (supporting reference sketches, **Include current 3D view**, and the **3D Laser Pointer**).

### Option C — Local self-hosted OpenAI-compatible model

3DPrintSmith works with any OpenAI-compatible endpoint. For example, the **Local Strata preset** (`http://localhost:18080/v1`) with a **blank API key** — self-hosted endpoints may work without a key (the client then omits the `Authorization` header).

The **/settings** page also includes a **Usage & Token History** card (`GET /api/settings/ai/usage?kind=llm|mesh`) with an **OpenSCAD LLM** | **Organic 3D** segmented toggle showing aggregate request counts, **Avg Latency** (or prompt/completion token totals for LLM), and recent request logs.

### Organic 3D Mesh Providers (Optional — `Organic 3D` Tab)

For sculpted figurines, characters, and organic meshes, configure the **Organic 3D Mesh Provider** card on **/settings** (stored independently from your Parametric CAD LLM settings):

- **Meshy API (`https://api.meshy.ai`):** Click the **Meshy API** quick-fill preset, paste an API key from `meshy.ai` (Dashboard → API Keys), click **Save Settings**, and **Test Connection**. Supports Text-to-3D and Image-to-3D (returns glTF 2.0 `.glb`, converted in-browser to binary STL and wrapped in OpenSCAD).
- **Tripo3D API (`https://api.tripo3d.ai`):** Click the **Tripo3D API** quick-fill preset, paste an API key from `platform.tripo3d.ai`, click **Save Settings**, and **Test Connection** (displays account balance). Supports Text-to-3D and Image-to-3D (returns `.glb`, converted in-browser to binary STL and wrapped in OpenSCAD).
- **Self-Hosted Hunyuan3D (`http://localhost:8085`):** Click the **Self-Hosted (Hunyuan3D)** quick-fill preset. Leave the API key blank for keyless local servers (or enter a bearer token if your server enforces auth), click **Save Settings**, and click **Test Connection** (probes `GET /health` and displays reported GPU/model info). Calls `POST /generate` and imports the returned binary STL directly into `cad_assets`.

### Security of stored keys

- API keys for both LLM (`user_ai_settings`) and organic 3D mesh providers (`user_mesh_ai_settings`) are **encrypted at rest with AES-256-GCM** (random IV per encryption, verified auth tag on decrypt).
- Keys are **decrypted only during an active upstream request** on the server and are **never returned** in any API response — only `hasKey` and the last 4 characters (`keyLast4`) are ever shown.
- Keys are **never logged**, not even on error paths.
- Changing the provider or base URL origin **requires re-entering (or removing) the API key**, so a stored key can never be redirected to a different host or provider.
- Upstream LLM and 3D mesh calls enforce **SSRF IPv4/IPv6 CIDR + DNS validation with IP pinning** (`urlSafety.ts`), block remote providers from pivoting model download URLs onto loopback hosts, and enforce **redirect-disabled, size-capped** responses (2 MB JSON, 15 MB GLB, 25 MB self-hosted STL).

---

## 7. Verification & Automated Test Commands

Run from the repo root:

| Command | What it does |
|---|---|
| `npm run typecheck` | TypeScript `tsc --noEmit` in strict mode — must pass with 0 errors |
| `npm run lint` | ESLint over `client` and `server` — must pass with 0 errors |
| `npm run build` | Production Vite build of the SPA into `dist/` |
| `npm start` | Start production Express API + static `dist/` SPA (`NODE_ENV=production`) |
| `npm test` | `tsx --test` + `supertest` suite against the real Express app and `TEST_DATABASE_URL`: **375 passing tests across 95 suites** (33 `server/tests/*.test.ts` files) covering API routes, security hardening, hosting, deep modules, CAD validation, offline `MCAD`/`BOSL2` libraries, organic 3D mesh providers, and WASM integration |
| `npm run test:e2e` | Playwright headless Chromium **12-journey full-workflow E2E suite** (`server/e2e/smoke.ts`) covering auth, versions/STL, image editor/lithophane WASM, AI settings/presets/models, multimodal AI, CAD upload/STL conversion/OpenCASCADE `.step`/AI CSG, Explore/Remix, 3D tools/multi-color Laser Pointer/AI Usage, mobile responsive audits, Overhangs/3D Ruler/Multi-format Export, Dark Mode/`BOSL2`/`MCAD`/Curved Lithophanes/Customizer/WCAG accessibility, and Organic 3D Mesh Settings & Studio Generation |

Notes:

- BOTH `npm test` and `npm run test:e2e` require `TEST_DATABASE_URL` in `.env`, distinct from `DATABASE_URL` (the test suite refuses to run against the same database).
- On a fresh machine, install the E2E browser first: `npx playwright install chromium`.

---

## 8. Manual End-to-End Test Checklist

A grader walkthrough covering the full app:

**Setup**

- [ ] Fresh clone → `cp .env.example .env` → fill secrets → `npm install` → `npm run migrate` → `npm run seed` → `npm run server-dev` + `npm run client-dev` → app loads at `:5173`

**Auth**

- [ ] Sign up a new user; log out; log back in; wrong password shows an error
- [ ] Refreshing the page keeps you logged in (session cookie)

**Project CRUD & Quick Start Bar**

- [ ] Create a project (starter version 1), rename it, add/edit its description, toggle private/public, delete it
- [ ] Click **Import CAD / STL** in the Dashboard **Quick Start Bar** (opens directly to the **CAD Files** tab), **Photo Lithophane**, and **Browse Explore** (verifying `npm run seed` sample public projects appear)

**Manual OpenSCAD, Customizer, Offline Libraries, 3D Preview, Printability, Quick 3D Edits & Multi-Format Export**

- [ ] Open a project, edit OpenSCAD code in the editor (including `include <BOSL2/std.scad>` or `use <MCAD/gears.scad>;`), test Copy Code, save via `Ctrl+S` or button
- [ ] Open `Customize (N)` in the code panel on a parametric model; adjust `number`, `string`, `boolean`, and `enum` controls + `Reset defaults` for live 3D preview updates (and verify public read-only projects allow live Customize & Download)
- [ ] 3D preview renders without a page freeze (verify **Compile Timer + Cancel + Recompile**); verify millimeter bounding-box dimensions and **Watertight / Open edges** badge; test **Camera Snap Views** (`Top`/`Front`/`Side`/`Iso`), **Z Cross-Section (`Section`)**, **Backlit**, `Reset View` (`F`), `Wireframe` (`W`), and **Overhangs (`>45°`)**
- [ ] Trigger an `Open edges` or `Floating part` warning (or introduce an OpenSCAD syntax error) and test the **`Fix with AI`** button
- [ ] Toggle **Measure** (`M`, 3D Ruler), click two points on the model, and verify Euclidean distance (`mm`) + `ΔX / ΔY / ΔZ` readouts and `Clear`
- [ ] Open **3D Edit** and test Rotate 90° (`X`/`Y`/`Z`), Mirror (`X`/`Y`/`Z`), Scale, **Lay Flat**, **Drop to Bed**, **Resize (mm)**, **Drill Hole** (`M3`/`M4`/`M5`/custom), **Text Stamp** (`Emboss`/`Deboss`), **Plane Cut**, and connected-island **Delete Object**
- [ ] Download **STL**, **3MF**, **OBJ**, and **GLB** exports and verify each file downloads cleanly

**Image Upload + Canvas Editor + Flat & Curved Lithophanes**

- [ ] Upload an image (or drag-and-drop onto the workspace); verify it appears in the image list
- [ ] Use the editor: **Bg Remove** (Magic-Wand with tolerance slider), **Draw** brush (black/white swatches), Eraser, Undo, Crop (plus **Cancel Crop**, Crop toggle-off, and `Esc` crop cancel), Brightness/Contrast, Grayscale, and Invert; save the edit (creates a derived PNG image)
- [ ] Run the Lithophane form in **Flat Plate**, **Curved Arc (`60°–240°`)**, and **360° Cylinder** modes; toggle **Backlit** preview mode in the 3D viewport
- [ ] Edit the lithophane's source image again and click **Use in model** on the derived image to create an `image_edit` version with rewritten `img_<id>.png` references; delete an unused image (and confirm referenced images return `409 Conflict`)

**Multi-Format CAD Upload, STL Conversion & OpenSCAD Import**

- [ ] Open the **CAD Files** tab in the Assets panel and upload a B-Rep file (`.step`/`.stp`/`.iges`/`.igs`/`.brep`) or 3D mesh (`.obj`/`.ply`/`.3mf`/`.glb`/`.gltf`/`.amf`/`.dae`/`.stl`); verify dimensions and triangle count appear on the staged card
- [ ] Toggle unit scaling (`Millimeters (1×)`, `Inches → mm (25.4×)`, `Meters → mm (1000×)`), `Y-up → Z-up`, and **Center on build plate**, then click **Download STL** and verify a valid binary `.stl` downloads directly from the browser
- [ ] Click **Import into Model** on a converted CAD file (or **Use in model** on a saved CAD asset); verify a `cad_import` version is created with `import("cad_<id>.<ext>");`, a studio thumbnail + `In model` badge appear, and deleting an unreferenced CAD asset works (while referenced ones return `409 Conflict`)
- [ ] Upload a 2D vector (`.svg` with custom extrude height & DPI, or `.dxf`) and click **Import into Model**; verify `linear_extrude(...)` renders in 3D
- [ ] Upload a `.scad` file and click **Import into Model**; verify its OpenSCAD source is imported directly into a new `cad_import` version

**Version Timeline, Diff & Restore**

- [ ] Timeline shows versions in order with source labels (`Blank`/`Manual`/`Lithophane`/`Image edit`/`CAD Import`/`AI`/`Restore`/`Remix`), `from vN` branch badges when branching from an older version, and selectable/expandable prompts (**`Show full prompt`** / **`Copy prompt`**)
- [ ] Click **Compare** on an older version to inspect the line-by-line **Version Code Diff** modal; restore an older version and confirm a new version appears with the same code
- [ ] Toggle the **Dark / Light** workshop theme in the navbar and verify contrast and persistence across reloads

**AI Settings, Model Picker, Usage History & Multi-Color 3D Laser Pointer**

- [ ] Configure Settings with **Gemini (Free Key)**, **Venice AI**, or **Local Strata** preset; Save Settings; **Test Connection** returns OK; click **Load Available Models** to pick a model (verifying **`Vision`** badges and verifying **Load Available Models** remains usable after editing the Model field) and inspect the **Usage & Token History** card (**OpenSCAD LLM** | **Organic 3D** toggle + **Avg Latency**)
- [ ] Configure the **Organic 3D Mesh Provider** card in `/settings` (**Meshy API**, **Tripo3D API**, or **Self-Hosted (Hunyuan3D)** via `http://localhost:8085`); Save Settings and verify **Test Connection**
- [ ] In a project, submit a text prompt in the **Parametric CAD** tab to generate a new AI version (and verify branch-aware ancestor prompt history skips rolled-back versions)
- [ ] Switch to the **Organic 3D** tab in the AI Prompt panel, switch between **Text-to-3D** and **Image-to-3D** modes, generate a sculpted mesh, verify switching back and forth preserves draft inputs without unmounting, and confirm the resulting `cad_<id>.stl` appears in **CAD Files** with a studio thumbnail, `In model` badge, and customizable `scale_factor` OpenSCAD wrapper
- [ ] Toggle **Laser** in the 3D preview, paint on the model with `Red` / `Green` / `Blue` / `Yellow`, verify **Include current 3D view** auto-attaches the annotated viewport snapshot + raycasted native OpenSCAD mm coordinates, and generate an AI edit
- [ ] Attach a reference image (sketch) and/or geometry image to the prompt and generate; verify the new version and its rendered preview
- [ ] Attach an uploaded `cad_<id>.<ext>` asset in the AI Prompt panel and ask for a Manifold CSG edit (e.g., adding a mounting bracket or cutout); verify the generated code uses `import("cad_<id>.<ext>")` and renders cleanly
- [ ] Without AI settings configured, generation shows a clear error (other features unaffected)

**Publish + Explore Search/Pagination + Public Read-Only View + Remix + Deleted-Original Attribution**

- [ ] Publish a project; it appears on `/explore` (search and pagination work; the `demo` seed projects show up)
- [ ] Log in as a second user (or `demo`); open the public project read-only — no edit controls
- [ ] Remix it (including a project with `cad_<id>.<ext>` assets); verify a new private project appears with copied images and CAD assets, rewritten `img_<id>.png` and `cad_<id>.<ext>` references, and the attribution line "Remixed from … by …"
- [ ] Unpublish/delete the original and reload the remix — attribution shows "Remixed from a deleted project" (no private data leaked)
- [ ] Try to open a private project by URL as a non-owner — you get a 404, not a 403

---

## 9. AI Use Statement

Per the course's AI-use policy, this project was built with agentic AI assistance and full human oversight:

- **Tools:** Antigravity CLI (agentic coding) was used for scaffolding, Express routes, migrations, React components, and tests.
- **Verification:** Every diff was reviewed, and each feature was tested by hand in the browser. API tests cover auth and ownership rules, and real models were printed to confirm the STLs are valid.
- **In-app AI:** 3DPrintSmith itself calls any OpenAI-compatible endpoint. Development was done against a self-hosted model; graders can use a free Gemini key (see §6). All non-AI features work without a key.
- **Learning:** OpenSCAD basics, `openscad-wasm`, three.js/react-three-fiber, and encrypting secrets in Node.