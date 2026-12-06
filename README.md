# PrintSmith

**PrintSmith** turns photos, sketches, and plain-English descriptions into 3D-printable STL files — no CAD software required.

> CS 2610 Final Project · Author: **Jacob Cardon** (solo)

---

## 1. Project Overview & Target Audience

Going from an idea to a printable file today usually means learning CAD software. PrintSmith lets you skip that. It targets hobbyists with 3D printers who don't know CAD — people who want to make custom parts, gifts (photo lithophanes), and remix other users' designs.

What you can do with PrintSmith:

- **Photo → lithophane without AI** — upload a photo, tweak it in a non-destructive image editor, and generate OpenSCAD `surface()` lithophane code instantly. No API key needed.
- **Sketch or text → OpenSCAD via AI** — describe a part ("phone stand, 80 mm wide, 15° tilt") and/or attach a picture of a paper sketch; any OpenAI-compatible LLM writes the OpenSCAD code. Follow-up prompts edit the current version.
- **In-browser 3D preview & STL download** — OpenSCAD compiles entirely client-side in a Web Worker via `@lofcz/openscad-wasm` (no native OpenSCAD install), rendered with Three.js / `@react-three/fiber`.
- **Multi-format CAD upload & 1-click STL conversion** — upload 16 CAD, 3D mesh, 2D vector, and OpenSCAD formats (`.step`/`.stp`, `.iges`/`.igs`, `.brep`, `.stl`, `.obj`, `.ply`, `.3mf`, `.glb`/`.gltf`, `.amf`, `.dae`, `.off`, `.svg`, `.dxf`, `.scad`), convert to normalized binary `.stl` in one click in the browser, or import into OpenSCAD for AI-assisted CSG modifications.
- **Non-destructive version timeline** — every change (AI edit, CAD import, new image, eraser cleanup, manual tweak) is saved as a new immutable version. Browse history, view any version, and restore it as a new version.
- **Explore gallery & Remix** — publish projects publicly, browse the Explore gallery, and remix anyone's public project into your own account (with origin attribution).

---

## 2. Core Features Implemented

**Accounts & projects**

- Sign up, log in, log out (bcrypt-hashed passwords, Postgres-backed session cookies)
- Projects dashboard: create and delete projects; Project header: rename, edit the project description, and toggle private/public visibility
- Private projects return `404` (never `403`) to non-owners, so existence is never leaked

**Geometry & editing**

- Photo → lithophane/heightmap generated as OpenSCAD `surface()` code — no AI needed
- Lightweight, non-destructive image editor: eraser brush with undo, crop, brightness/contrast, invert, grayscale
- Manual OpenSCAD code editor (CodeMirror) with syntax-preserving text editing
- Image derivation lineage: edits of an image are tracked via `derived_from_image_id`

**Multi-format CAD upload & STL conversion (16 supported formats)**

- **B-Rep CAD (converted to binary STL in-browser via OpenCASCADE WASM `occt-import-js`):** `.step`, `.stp`, `.iges`, `.igs`, `.brep`
- **3D Meshes (converted to binary STL in-browser via Three.js):** `.stl` (binary & ASCII), `.obj`, `.ply`, `.3mf`, `.glb`, `.gltf`, `.amf`, `.dae` (Collada)
- **Native OpenSCAD 3D, 2D & Source:** `.off`, `.svg` (2D vector extrusion with configurable height & DPI), `.dxf` (2D CAD extrusion), `.scad` (direct OpenSCAD source import)
- **1-click browser CAD-to-STL converter (`Download STL`):** Convert any B-Rep CAD or 3D mesh file directly to a normalized binary `.stl` in the browser (no server round-trip required for download-only conversion), with optional unit scaling (`mm`, `in → mm`, `m → mm`), `Y-up → Z-up` rotation, and **Center on build plate** alignment
- **Save or Import into Model:** Store converted CAD assets (`cad_<id>.<ext>`) on the project or import them directly as a `cad_import` OpenSCAD version (including `linear_extrude()` wrappers for `.svg`/`.dxf` and direct UTF-8 import for `.scad`)

**AI integration**

- Text prompt and/or sketch image → OpenSCAD code; reference and geometry image attachment roles
- **AI-assisted CAD modifications:** Attach uploaded `cad_<id>.<ext>` assets (alongside exact millimeter bounding boxes, `sizeX × sizeY × sizeZ`, and triangle counts) so the AI can perform Manifold CSG edits around existing CAD geometry via `import("cad_<id>.<ext>")`
- Per-user AI settings: base URL, model, and API key (encrypted at rest, never sent to the client)
- Test Connection button and request logging (`ai_requests` table, success and error)

**3D preview**

- In-browser STL compilation with `@lofcz/openscad-wasm` in a Web Worker (Manifold backend)
- Interactive Three.js preview (`@react-three/fiber` + `@react-three/drei`) with Reset View, Wireframe toggle, and an mm bounding-box readout (with a 220x220 mm build-plate warning), plus one-click STL download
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
- Three.js + `@react-three/fiber` / `@react-three/drei` for 3D preview, canvas thumbnail capture, and in-browser mesh conversion (`STLLoader`/`STLExporter`, `OBJLoader`, `PLYLoader`, `3MFLoader`, `GLTFLoader`, `AMFLoader`, `ColladaLoader`)
- CodeMirror (`@uiw/react-codemirror`) for the OpenSCAD editor
- `@lofcz/openscad-wasm` runs in a dedicated Web Worker (`client/src/workers/openscadWorker.ts`) so the UI never freezes and no native OpenSCAD binary is needed
- `occt-import-js` (OpenCASCADE WASM) runs lazily in a dedicated Web Worker (`client/src/workers/occtImportWorker.ts`) to tessellate B-Rep CAD files (`.step`/`.stp`, `.iges`/`.igs`, `.brep`) into binary STL in the browser
- Layered MVVM-style structure: `api/` & `lib/` (zero React; includes `cadConverter.ts` and `openScadRenderer.ts`) → `contexts/` & `hooks/` → `components/` → `pages/`

**Backend — Express JSON API (TypeScript, layered MVC)**

- `routes/` → `controllers/` → `models/` & `services/`; models own parameterized SQL, services own crypto/AI/SCAD logic
- PostgreSQL via raw `pg` pool — no ORM; all app state (users, projects, immutable versions, image lineage, remix relationships, encrypted AI settings, AI request logs) lives in Postgres
- `express-session` + `connect-pg-simple` for server-side sessions; `bcrypt` for password hashing
- AES-256-GCM encryption of per-user AI API keys (`CryptoService`), decrypted only inside an active LLM request
- All LLM requests originate server-side, so user API keys never reach the browser

**CAD asset endpoints & binary asset exception:** CAD assets are managed via `GET /api/projects/:projectId/cad-assets`, `POST /api/projects/:projectId/cad-assets`, and `GET /api/cad-assets/:cadAssetId`. The API is JSON-only except for three raw-byte GET routes — `GET /api/images/:imageId` (stored image bytes), `GET /api/versions/:versionId/thumbnail` (version thumbnail PNGs), and `GET /api/cad-assets/:cadAssetId` (stored CAD asset bytes served with `Content-Type: application/octet-stream`, `Content-Disposition: attachment`, and `X-Content-Type-Options: nosniff`). Every other endpoint, including uploads and all error responses, returns JSON.

**Database schema** (`server/migrations/001_init.sql`–`004_defer_asset_fks.sql`): `users`, `user_ai_settings`, `projects`, `versions` (self-referencing `parent_version_id` tree, including `cad_import` source), `images` (with `derived_from_image_id`), `version_images` (PK `(version_id, image_id, role)` so one image can be both `reference` and `geometry`), `cad_assets`, `version_cad_assets` (with deferred asset FKs for safe project cascades), plus the `session` table and `ai_requests` log.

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

> **You do not need an API key to use most of PrintSmith.** Lithophanes, the image editor, manual OpenSCAD editing, 3D preview, STL download, Explore, and Remix all work completely offline from any LLM. AI generation is the only feature that requires a configured provider.

### Option A — Free Gemini API Key (recommended for graders)

1. Go to **Google AI Studio**: https://aistudio.google.com and sign in with a Google account.
2. Click **Get API key** → **Create API key** and copy the key (it's free).
3. In PrintSmith, open **/settings** (Settings page from the navbar).
4. Click the **'Gemini (Free Key)' quick-fill preset** — it fills in:
   - Base URL: `https://generativelanguage.googleapis.com/v1beta/openai`
   - Model: `gemini-2.5-flash`
5. Paste your API key into the API key field.
6. Click **Save Settings**, then **Test Connection** — you should see an OK result with the model name and latency.

### Option B — Local self-hosted OpenAI-compatible model

PrintSmith works with any OpenAI-compatible endpoint. For example, the **Local Strata preset** (`http://localhost:18080/v1`) with a **blank API key** — self-hosted endpoints may work without a key (the client then omits the `Authorization` header).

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
| `npm run test:e2e` | Playwright full-workflow headless-browser E2E suite (8 journeys covering auth, versions/STL, image editor/lithophane WASM, AI settings, multimodal AI, CAD upload/STL conversion/OpenCASCADE `.step`/AI CSG, Explore/Remix, and responsive checks) |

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

**Project CRUD**

- [ ] Create a project (starter version 1), rename it, add/edit its description, toggle private/public, delete it

**Manual OpenSCAD + 3D Preview + STL Download**

- [ ] Open a project, edit the OpenSCAD code in the editor, test Copy Code, save as a manual version
- [ ] 3D preview renders without a page freeze; test Reset View and the Wireframe toggle; a compile error shows the stderr diagnostics
- [ ] Introduce an OpenSCAD syntax error; with AI settings configured, test "Fix with AI" to repair the compile error
- [ ] Download the STL and confirm it's a valid binary STL

**Image Upload + Canvas Editor + Lithophane Generation**

- [ ] Upload an image; verify it appears in the image list
- [ ] Use the editor: eraser (with undo), crop, brightness/contrast; save the edit (creates a derived PNG image)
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

**AI Settings + Test Connection + Multimodal AI & CAD CSG Generation**

- [ ] Configure Settings with a Gemini (or local) key; Save Settings; Test Connection returns OK
- [ ] In a project, submit a text prompt to generate a new AI version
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
- **In-app AI:** PrintSmith itself calls any OpenAI-compatible endpoint. Development was done against a self-hosted model; graders can use a free Gemini key (see §6). All non-AI features work without a key.
- **Learning:** OpenSCAD basics, `openscad-wasm`, three.js/react-three-fiber, and encrypting secrets in Node.