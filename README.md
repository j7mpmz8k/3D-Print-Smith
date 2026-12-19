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
  - **Organic 3D Mesh (3D Diffusion):** switch to the **Organic 3D** tab in the AI Prompt panel to generate sculpted figurines, characters, and organic meshes from a text prompt and/or reference image via **Meshy API** or **Tripo3D API** — automatically converting to binary STL, storing in **CAD Files**, and wrapping with a customizable `scale_factor` in OpenSCAD.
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
  - Per-user LLM settings: base URL, model, and API key (encrypted at rest, never sent to the client), with **Venice AI** and **OpenAI-Compatible** quick-fill presets (works with any OpenAI-compatible endpoint)
  - Live **Load Available Models** picker (`GET /api/settings/ai/models` with automatic **`Vision`** badges, remaining usable even while browsing or changing models before saving), Test Connection button, request/token logging (`ai_requests` table), and **Usage & Token History** card (`GET /api/settings/ai/usage?kind=llm|mesh`) with an **OpenSCAD LLM** | **Organic 3D** toggle and **Avg Latency** summary
- **Organic 3D Mesh (3D Diffusion):**
  - Kept-mounted **Parametric CAD** and **Organic 3D** tabs inside `PromptPanel` preserve draft prompts, selections, and active jobs while switching modes (while locking concurrent generation across both modes), with an explicit **Text-to-3D** | **Image-to-3D** mode toggle and harmonized attachment cards
  - **BYOK Text-to-3D & Image-to-3D** via **Meshy API** (`https://api.meshy.ai`) or **Tripo3D API** (`https://api.tripo3d.ai`) — a custom self-hosted mesh server URL can also be configured — set up separately in `/settings` with AES-256-GCM encrypted keys and provider connection tests (Image-to-3D filenames derive `<slug>-3d.stl`/`.glb` from the reference image)
  - Remote GLB outputs from Meshy/Tripo3D are validated (glTF 2.0 header + size caps), converted in-browser to binary STL (`Y-up → Z-up`, centered on the build plate), stored in **CAD Files**, and wrapped with a customizable `scale_factor` in OpenSCAD; a custom self-hosted server may return binary STL directly, validated and saved server-side into `cad_assets` and a new project version; attempts are logged with `request_kind = 'mesh'` (redacted errors, zero raw prompt or image bytes persisted)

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

> [!NOTE]
> **API keys for grading:** I will email you a **Venice AI** API key (OpenSCAD LLM) and a **Meshy** API key (Organic 3D). Paste them into **/settings** as described in §6 — keys are encrypted at rest (AES-256-GCM) and never sent back to the browser. All non-AI features work without any key.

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

Open **http://localhost:5173** in your browser. The Vite dev server proxies `/api` requests to the Express server on port 3000.

### Accounts & Logging In

- **Create a new account (works right after `npm run migrate`):** A fresh database has no accounts unless you ran `npm run seed`. Opening `http://localhost:5173` while signed out redirects to `/login` — click **Sign up** (or open `/signup`), enter any username (**3–30 characters**, case-sensitive) and password (**at least 8 characters**, no email required), and submit. You are logged in automatically and redirected to your Dashboard.
- **Log in with the demo account (if you ran `npm run seed`):** At `/login`, sign in with username **`demo`** and password **`demo-password-123`**. This account owns 3 pre-seeded public sample projects (**Mountain Sunset Lithophane**, **Adjustable Phone Stand**, and **Snap-Fit Storage Box**).
- **Public browsing & multi-user features:** The **Explore** gallery (`/explore`) and public projects are browsable without logging in (including live **Customize & Download**). Log out from the navbar and sign up as a second account to test **Remix** or verify that private projects return `404` to non-owners.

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

### OpenSCAD LLM — Venice AI (OpenAI-compatible, key provided by email)

Venice AI exposes a standard **OpenAI-compatible API** (`https://api.venice.ai/api/v1`), so the emailed Venice API key works directly through 3DPrintSmith's standard `/chat/completions` and `/models` client — no provider-specific SDK is required.

1. Open **/settings** (Settings in the navbar) and click the **Venice AI** quick-fill preset — it fills in:
   - Base URL: `https://api.venice.ai/api/v1`
   - Default model: `qwen3-vl-235b-a22b`
2. Paste the emailed Venice API key into the **API Key** field.
3. Click **Save Settings**, then **Test Connection** — you should see the model name and latency.
4. Click **Load Available Models** to browse and filter the key's models and pick one. Models tagged **`Vision`** support reference sketches, **Include current 3D view**, and the **3D Laser Pointer**.

### Alternative — Any OpenAI-compatible endpoint

Click the **OpenAI-Compatible** preset (it clears Base URL and Model), then enter any OpenAI-compatible base URL (ending in `/v1`), a model name, and that provider's API key. Save Settings and Test Connection as above.

The **/settings** page also includes a **Usage & Token History** card (`GET /api/settings/ai/usage?kind=llm|mesh`) with an **OpenSCAD LLM** | **Organic 3D** segmented toggle showing aggregate request counts, **Avg Latency** (or prompt/completion token totals for LLM), and recent request logs.

### Organic 3D — Meshy API (key provided by email)

The **Organic 3D Mesh Provider** card on **/settings** is stored separately from the LLM settings above:

1. Click the **Meshy API** quick-fill preset (Base URL `https://api.meshy.ai`).
2. Paste the emailed Meshy API key, click **Save Settings**, then **Test Connection**.
3. In a project, open the **Organic 3D** tab of the AI Prompt panel and generate with **Text-to-3D** or **Image-to-3D**. The returned `.glb` is converted in-browser to binary STL, saved to **CAD Files**, and wrapped in OpenSCAD with a `scale_factor`.

**Optional alternative — Tripo3D API:** click the **Tripo3D API** preset (`https://api.tripo3d.ai`), paste a key from `platform.tripo3d.ai`, Save Settings, and Test Connection (shows account balance).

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
| `npm test` | `tsx --test` + `supertest` suite against the real Express app and `TEST_DATABASE_URL`: **388 passing tests across 97 suites** (34 `server/tests/*.test.ts` files) covering API routes, security hardening, hosting, deep modules, CAD validation, offline `MCAD`/`BOSL2` libraries, organic 3D mesh providers, and WASM integration |
| `npm run test:e2e` | Playwright headless Chromium **12-journey full-workflow E2E suite** (`server/e2e/smoke.ts`) covering auth, versions/STL, image editor/lithophane WASM, AI settings/presets/models, multimodal AI, CAD upload/STL conversion/OpenCASCADE `.step`/AI CSG, Explore/Remix, 3D tools/multi-color Laser Pointer/AI Usage, mobile responsive audits, Overhangs/3D Ruler/Multi-format Export, Dark Mode/`BOSL2`/`MCAD`/Curved Lithophanes/Customizer/WCAG accessibility, and Organic 3D Mesh Settings & Studio Generation |

Notes:

- BOTH `npm test` and `npm run test:e2e` require `TEST_DATABASE_URL` in `.env`, distinct from `DATABASE_URL` (the test suite refuses to run against the same database).
- On a fresh machine, install the E2E browser first: `npx playwright install chromium`.

---

## 8. AI Use Statement

Per the course's AI-use policy and [PROPOSAL.md](PROPOSAL.md), this project was built with agentic AI assistance and full human oversight:

- **Tools & Multi-Agent Workflow:** Built using **Antigravity CLI** and **OpenCode**, orchestrated with a custom reusable multi-agent **`factory` skill** included in this repository at [`skills/factory/`](skills/factory/SKILL.md) (alongside its bundled coding standards in [`skills/factory/CODING_STANDARDS.md`](skills/factory/CODING_STANDARDS.md) and worker/audit scripts in [`skills/factory/scripts/`](skills/factory/scripts/)). Spec-driven development and living documentation (`SPEC.md`, `AGENTS.md`, `ARCHITECTURE.md`) kept parallel implementation workers isolated while independent challenger/auditor agents verified each milestone.
- **Verification & TDD:** Automated API, database, and browser E2E tests (`npm test` + `npm run test:e2e`) guide and prove AI-written code alongside strict TypeScript (`npm run typecheck`) and ESLint (`npm run lint`) gates. Every diff was reviewed, each feature was tested by hand in the browser, and real models were printed to confirm the STLs are valid.
- **In-app AI:** 3DPrintSmith calls any OpenAI-compatible LLM endpoint plus optional 3D diffusion providers for organic meshes. Graders receive an OpenAI-compatible **Venice AI** API key and a **Meshy** API key by email (see §6). All non-AI features work without a key.
- **Learning:** OpenSCAD basics, `openscad-wasm`, `occt-import-js`, three.js/react-three-fiber, 3D diffusion APIs, and encrypting secrets in Node.