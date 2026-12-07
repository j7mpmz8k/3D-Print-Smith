# 3DPrintSmith

**3DPrintSmith** turns photos, sketches, and plain-English descriptions into 3D-printable STL files — no CAD software required.

> CS 2610 Final Project · Author: **Jacob Cardon** (solo)

---

## 1. Project Overview & Target Audience

Going from an idea to a printable file today usually means learning CAD software. 3DPrintSmith lets you skip that. It targets hobbyists with 3D printers who don't know CAD — people who want to make custom parts, gifts (photo lithophanes), and remix other users' designs.

What you can do with 3DPrintSmith:

- **One-click Starter Templates** — jump straight into parametric *Phone Stand*, *Snap-Fit Box*, or *Keychain Tag* projects with live parameter sliders, or open directly to the 16-format *Import CAD / STL* importer.
- **Photo → lithophane without AI** — upload a photo, clean it up in a non-destructive 2D image editor (Magic-Wand background removal, Black/White Draw brush, Eraser, Crop, Brightness/Contrast, Grayscale, Invert), and generate OpenSCAD `surface()` lithophane code instantly. No API key needed.
- **Sketch, text, or 3D Laser Pointer → OpenSCAD via AI** — describe a part, attach a sketch, or paint directly on the 3D model with the multi-color **3D Laser Pointer** (`Red`, `Green`, `Blue`, `Yellow`) to send an annotated viewport snapshot and exact millimeter coordinates to any OpenAI-compatible LLM.
- **In-browser 3D preview, quick edits, printability & export** — OpenSCAD compiles client-side in a Web Worker via `@lofcz/openscad-wasm`, with **Customize** parameter sliders, **Quick 3D Edit** tools (Rotate, Mirror, Scale, **Plane Cut**, **Delete Object**), **Overhangs (`>45°`)** & **Floating part** checks, a **3D Ruler (`Measure`)**, volume/PLA weight stats, and 1-click **STL / OBJ / GLB** downloads.
- **Multi-format CAD upload & 1-click STL conversion** — upload 16 CAD, 3D mesh, 2D vector, and OpenSCAD formats (`.step`/`.stp`, `.iges`/`.igs`, `.brep`, `.stl`, `.obj`, `.ply`, `.3mf`, `.glb`/`.gltf`, `.amf`, `.dae`, `.off`, `.svg`, `.dxf`, `.scad`), convert to normalized binary `.stl` in one click in the browser, or import into OpenSCAD for AI-assisted CSG modifications.
- **Non-destructive version timeline & Explore / Remix** — every change is saved as an immutable version you can browse or restore; publish projects to the Explore gallery and remix anyone's public project into your own account (with origin attribution).

---

## 2. Core Features Implemented

**Accounts & projects**

- Sign up, log in, log out (bcrypt-hashed passwords, Postgres-backed session cookies)
- Projects dashboard: create and delete projects, plus **4 one-click Starter Templates** (*Phone Stand*, *Snap-Fit Box*, and *Keychain Tag* with interactive parameter sliders, plus *Import CAD / STL* opening directly to the **CAD Files** tab)
- Project header: rename, edit the project description, and toggle private/public visibility
- Private projects return `404` (never `403`) to non-owners, so existence is never leaked

**Geometry & editing**

- Photo → lithophane/heightmap generated as OpenSCAD `surface()` code — no AI needed
- Lightweight, non-destructive 2D image editor: Magic-Wand **Bg Remove** (tolerance slider) and **Draw** brush (black/white swatches) alongside Eraser, Undo, Crop, Brightness/Contrast, Grayscale, and Invert
- Manual OpenSCAD code editor (CodeMirror) with syntax-preserving text editing and **Customize Parameter Sliders** (`Customize (N)` in the code panel) with live 3D preview for any top-level OpenSCAD variable (`[min:max]` hints supported)
- **Quick 3D Edit Tools** (`3D Edit` toolbar): Rotate 90° (`X`/`Y`/`Z`), Mirror (`X`/`Y`/`Z`), Scale, **Plane Cut** (with live translucent Z cutting plane), and connected-island **Delete Object** (hover-highlight and remove individual disconnected solids)
- Image derivation lineage: edits of an image are tracked via `derived_from_image_id`

**Multi-format CAD upload & STL conversion (16 supported formats)**

- **B-Rep CAD (converted to binary STL in-browser via OpenCASCADE WASM `occt-import-js`):** `.step`, `.stp`, `.iges`, `.igs`, `.brep`
- **3D Meshes (converted to binary STL in-browser via Three.js):** `.stl` (binary & ASCII), `.obj`, `.ply`, `.3mf`, `.glb`, `.gltf`, `.amf`, `.dae` (Collada)
- **Native OpenSCAD 3D, 2D & Source:** `.off`, `.svg` (2D vector extrusion with configurable height & DPI), `.dxf` (2D CAD extrusion), `.scad` (direct OpenSCAD source import)
- **1-click browser CAD-to-STL converter (`Download STL`):** Convert any B-Rep CAD or 3D mesh file directly to a normalized binary `.stl` in the browser (no server round-trip required for download-only conversion), with optional unit scaling (`mm`, `in → mm`, `m → mm`), `Y-up → Z-up` rotation, and **Center on build plate** alignment
- **Save or Import into Model:** Store converted CAD assets (`cad_<id>.<ext>`) on the project or import them directly as a `cad_import` OpenSCAD version (including `linear_extrude()` wrappers for `.svg`/`.dxf` and direct UTF-8 import for `.scad`)

**AI integration**

- Text prompt and/or sketch image → OpenSCAD code; reference and geometry image attachment roles
- **Multi-Color 3D Laser Pointer (`Red`, `Green`, `Blue`, `Yellow`):** Paint directly on the 3D model to send both an annotated 3D viewport snapshot and exact raycasted native OpenSCAD millimeter coordinates per color — plus an optional **Include current 3D view** toggle and branch-aware ancestor prompt history (skipping rolled-back versions)
- **AI-assisted CAD modifications:** Attach uploaded `cad_<id>.<ext>` assets (alongside exact millimeter bounding boxes, `sizeX × sizeY × sizeZ`, and triangle counts) so the AI can perform Manifold CSG edits around existing CAD geometry via `import("cad_<id>.<ext>")`
- Per-user AI settings: base URL, model, and API key (encrypted at rest, never sent to the client), with **Gemini (Free Key)**, **Venice AI**, and **Local Strata** quick-fill presets
- Live **Load Available Models** picker (`GET /api/settings/ai/models` with automatic **`Vision`** badges), Test Connection button, request/token logging (`ai_requests` table), and **Usage & Token History** card (`GET /api/settings/ai/usage`)

**3D preview, printability & export**

- In-browser STL compilation with `@lofcz/openscad-wasm` in a Web Worker (Manifold backend)
- Interactive Three.js preview (`@react-three/fiber` + `@react-three/drei`) with `Wireframe` and `Reset View` controls, millimeter bounding-box readout (with a 220×220 mm build-plate warning), and **Multi-Format 3D Export** (1-click **STL**, **OBJ**, and **GLB** downloads)
- **Printability & Measurement Tools:** Volume (`cm³`), estimated PLA weight (`g`), triangle count, **Overhangs (`>45°`)** orange face highlighter, automatic **Floating part** warning, and **3D Ruler (`Measure`)** point-to-point millimeter distance + `ΔX / ΔY / ΔZ` tool
- 1-click Copy Code in the CodeMirror editor, and 1-click "Fix with AI" on OpenSCAD compile errors
- Automatic version thumbnails captured from the 3D canvas

**Versioning & sharing**

- Version timeline per project (view any version, restore as a new version)
- Explore gallery with search and pagination over public projects
- Public read-only project view, publish/unpublish toggle
- Remix copies a public project into your account, rewrites `img_<id>.png` and `cad_<id>.<ext>` references (cloning both images and CAD assets), and tracks origin — with graceful "Remixed from a deleted project" attribution when the original is unpublished/deleted

**Out of scope (stretch ideas, intentionally not implemented):** likes/favorites, side-by-side version diff, AI mesh generation (e.g. Meshy) for organic shapes, curved/cylindrical lithophanes, automatic compile-error retry loop (1-click manual "Fix with AI" is implemented).

---

## 3. Architecture & Tech Stack

**Frontend — React SPA (Vite, TypeScript, strict mode)**

- React 18 + React Router 6 + Vite 6
- Three.js + `@react-three/fiber` / `@react-three/drei` for 3D preview, canvas thumbnail capture, raycasted 3D Laser Pointer / 3D Ruler / Delete Object picking, and in-browser mesh conversion & multi-format export (`STLLoader`/`STLExporter`, `OBJLoader`/`OBJExporter`, `GLTFLoader`/`GLTFExporter`, `PLYLoader`, `3MFLoader`, `AMFLoader`, `ColladaLoader`)
- CodeMirror (`@uiw/react-codemirror`) for the OpenSCAD editor
- `@lofcz/openscad-wasm` runs in a dedicated Web Worker (`client/src/workers/openscadWorker.ts`) so the UI never freezes and no native OpenSCAD binary is needed
- `occt-import-js` (OpenCASCADE WASM) runs lazily in a dedicated Web Worker (`client/src/workers/occtImportWorker.ts`) to tessellate B-Rep CAD files (`.step`/`.stp`, `.iges`/`.igs`, `.brep`) into binary STL in the browser
- Layered MVVM-style structure: `api/` & `lib/` (zero React; includes `cadConverter.ts`, `openScadRenderer.ts`, `printabilityCheck.ts`, `meshExporter.ts`, `meshIslands.ts`, `stlPrintStats.ts`, `scadParams.ts`, `scadTransforms.ts`, `laserUtils.ts`, and `starterTemplates.ts`) → `contexts/` & `hooks/` → `components/` → `pages/`

**Backend — Express JSON API (TypeScript, layered MVC)**

- `routes/` → `controllers/` → `models/` & `services/`; models own parameterized SQL, services own crypto/AI/SCAD logic
- PostgreSQL via raw `pg` pool — no ORM; all app state (users, projects, immutable versions, image lineage, remix relationships, encrypted AI settings, AI request logs) lives in Postgres
- `express-session` + `connect-pg-simple` for server-side sessions; `bcrypt` for password hashing
- AES-256-GCM encryption of per-user AI API keys (`CryptoService`), decrypted only inside an active LLM request
- All LLM requests originate server-side, so user API keys never reach the browser

**CAD asset endpoints & binary asset exception:** CAD assets are managed via `GET /api/projects/:projectId/cad-assets`, `POST /api/projects/:projectId/cad-assets`, and `GET /api/cad-assets/:cadAssetId`. The API is JSON-only except for three raw-byte GET routes — `GET /api/images/:imageId` (stored image bytes), `GET /api/versions/:versionId/thumbnail` (version thumbnail PNGs), and `GET /api/cad-assets/:cadAssetId` (stored CAD asset bytes served with `Content-Type: application/octet-stream`, `Content-Disposition: attachment`, and `X-Content-Type-Options: nosniff`). Every other endpoint, including uploads and all error responses, returns JSON.

**Database schema** (`server/migrations/001_init.sql`–`005_ai_usage_tokens.sql`): `users`, `user_ai_settings`, `projects`, `versions` (self-referencing `parent_version_id` tree, including `cad_import` source), `images` (with `derived_from_image_id`), `version_images` (PK `(version_id, image_id, role)` so one image can be both `reference` and `geometry`), `cad_assets`, `version_cad_assets` (with deferred asset FKs for safe project cascades), plus the `session` table and `ai_requests` log (with `prompt_tokens` / `completion_tokens` accounting).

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

The **/settings** page also includes a **Usage & Token History** card (`GET /api/settings/ai/usage`) showing aggregate request counts, prompt/completion token totals, and recent request logs.

### Security of stored keys

- API keys are **encrypted at rest with AES-256-GCM** (random IV per encryption, verified auth tag on decrypt).
- Keys are **decrypted only during an active LLM request** on the server and are **never returned** in any API response — only `hasKey` and the last 4 characters (`keyLast4`) are ever shown.
- Keys are **never logged**, not even on error paths.
- Changing the provider URL to a different origin **requires re-entering the API key**, so a stored key can never be redirected to a different host.
- Upstream LLM responses are **redirect-disabled and size-capped**.

---

## 7. Verification & Automated Test Commands

Run from the repo root:

| Command | What it does |
|---|---|
| `npm run typecheck` | TypeScript `tsc --noEmit` in strict mode — must pass with 0 errors |
| `npm run lint` | ESLint over `client` and `server` — must pass with 0 errors |
| `npm run build` | Production Vite build of the SPA |
| `npm test` | `node:test` + `supertest` suite against the real Express app and a real test PostgreSQL database (`TEST_DATABASE_URL`): API route tests (auth, ownership, privacy, CRUD, CAD assets, remix) plus deep-module tests (crypto, SCAD parser, CAD validation, AI service with an injected fetch stub, and WASM integration tests) |
| `npm run test:e2e` | Playwright full-workflow headless-browser E2E suite (9 journeys covering auth, versions/STL, image editor/lithophane WASM, AI settings/presets/models, multimodal AI, CAD upload/STL conversion/OpenCASCADE `.step`/AI CSG, Explore/Remix, M8 3D tools/Customize sliders/multi-color Laser Pointer/AI Usage, and desktop/mobile responsive audits) |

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

**Project CRUD & Starter Templates**

- [ ] Create a project (starter version 1), rename it, add/edit its description, toggle private/public, delete it
- [ ] Click each Dashboard **Starter Template** (*Phone Stand*, *Snap-Fit Box*, *Keychain Tag*) and verify it opens with interactive `Customize (N)` sliders; click *Import CAD / STL* and verify it opens directly to the **CAD Files** tab

**Manual OpenSCAD, Customize Sliders, 3D Preview, Printability, Quick 3D Edits & Multi-Format Export**

- [ ] Open a project, edit the OpenSCAD code in the editor, test Copy Code, save as a manual version
- [ ] Open `Customize (N)` in the code panel on a parametric template; drag sliders for live 3D preview updates and save as a new version
- [ ] 3D preview renders without a page freeze; verify volume (`cm³`), estimated PLA weight (`g`), and triangle count readout; test `Reset View`, `Wireframe`, and **Overhangs (`>45°`)** orange face highlighting (and verify **Floating part** amber warning on a disconnected mid-air solid)
- [ ] Toggle **Measure** (3D Ruler), click two points on the model, and verify Euclidean distance (`mm`) + `ΔX / ΔY / ΔZ` readouts and `Clear`
- [ ] Open **3D Edit** and test Rotate 90° (`X`/`Y`/`Z`), Mirror (`X`/`Y`/`Z`), Scale, **Plane Cut** (translucent Z cutting plane + `Apply Cut`), and connected-island **Delete Object** on a multi-solid model
- [ ] Introduce an OpenSCAD syntax error; with AI settings configured, test "Fix with AI" to repair the compile error
- [ ] Download **STL**, **OBJ**, and **GLB** exports and verify each file downloads cleanly

**Image Upload + Canvas Editor + Lithophane Generation**

- [ ] Upload an image; verify it appears in the image list
- [ ] Use the editor: **Bg Remove** (Magic-Wand with tolerance slider), **Draw** brush (black/white swatches), Eraser, Undo, Crop, Brightness/Contrast, Grayscale, and Invert; save the edit (creates a derived PNG image)
- [ ] Run the Lithophane form on an image; verify a new lithophane version renders a photo-relief plate; adjust parameters (invert, thickness, border)
- [ ] Edit the lithophane's source image again and click **Use in model** on the derived image to create an image_edit version with rewritten `img_<id>.png` references

**Multi-Format CAD Upload, STL Conversion & OpenSCAD Import**

- [ ] Open the **CAD Files** tab in the Assets panel and upload a B-Rep file (`.step`/`.stp`/`.iges`/`.igs`/`.brep`) or 3D mesh (`.obj`/`.ply`/`.3mf`/`.glb`/`.gltf`/`.amf`/`.dae`/`.stl`); verify dimensions and triangle count appear on the staged card
- [ ] Toggle unit scaling (`Millimeters (1×)`, `Inches → mm (25.4×)`, `Meters → mm (1000×)`), `Y-up → Z-up`, and **Center on build plate**, then click **Download STL** and verify a valid binary `.stl` downloads directly from the browser
- [ ] Click **Import into Model** on a converted CAD file (or saved CAD asset); verify a `cad_import` version is created with `import("cad_<id>.<ext>");` and renders in the 3D preview
- [ ] Upload a 2D vector (`.svg` with custom extrude height & DPI, or `.dxf`) and click **Import into Model**; verify `linear_extrude(...)` renders in 3D
- [ ] Upload a `.scad` file and click **Import into Model**; verify its OpenSCAD source is imported directly into a new `cad_import` version

**Version Timeline + Restore**

- [ ] Timeline shows versions in order with source labels (blank/manual/lithophane/image_edit/cad_import/ai/restore/remix)
- [ ] View an older version; restore it; confirm a new version appears with the same code

**AI Settings, Model Picker, Usage History & Multi-Color 3D Laser Pointer**

- [ ] Configure Settings with **Gemini (Free Key)**, **Venice AI**, or **Local Strata** preset; Save Settings; **Test Connection** returns OK; click **Load Available Models** to pick a model (verifying **`Vision`** badges) and inspect the **Usage & Token History** card
- [ ] In a project, submit a text prompt to generate a new AI version (and verify branch-aware ancestor prompt history skips rolled-back versions)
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