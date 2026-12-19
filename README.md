# 3DPrintSmith

**3DPrintSmith** turns plain-English descriptions, photos, sketches, and CAD/mesh files into 3D-printable models — no CAD software required.

> CS 2610 Final Project · Author: **Jacob Cardon** (solo) · Proposal: [PROPOSAL.md](PROPOSAL.md)

---

## 1. Overview & Features

Built for 3D-printer hobbyists who don't know CAD. Everything runs in the browser except persistence and server-proxied AI requests.

- **Dual-mode AI Studio:**
  - **Parametric CAD (OpenSCAD LLM):** generate or iterate on OpenSCAD code from text prompts, attached sketches, CAD assets, or painted **3D Laser Pointer** marks (annotated 3D viewport snapshot + exact millimeter coordinates).
  - **Organic 3D (3D Diffusion):** generate sculpted meshes from text or reference images via **Meshy API** or **Tripo3D API**, converted in-browser to binary STL and wrapped in OpenSCAD with a `scale_factor` slider.
- **Photo → Lithophane (No AI Required):** non-destructive 2D image editor (Magic-Wand **Bg Remove**, **Draw**, Eraser, Crop, Brightness/Contrast, Grayscale, Invert) generating **Flat Plate**, **Curved Arc**, or **360° Cylinder** lithophanes with **Backlit** preview.
- **In-Browser 3D Workshop & Export:** `@lofcz/openscad-wasm` (Manifold backend + offline **MCAD**, **BOSL2**, and bundled fonts), interactive Three.js preview, **OpenSCAD Customizer**, **Quick `3D Edit`** tools (Rotate, Mirror, Scale, Plane Cut, Delete Object, Lay Flat, Drop to Bed, Resize, Drill Hole, Text Stamp), **Watertight / Overhangs / Floating Parts** checks (with 1-click **Fix with AI**), **Section** slicer, **Measure** 3D ruler, Dark/Light theme, and **STL / 3MF / OBJ / GLB** export.
- **16-Format CAD Upload & Converter:** upload `.step`/`.stp`/`.iges`/`.igs`/`.brep` (tessellated in-browser via OpenCASCADE WASM `occt-import-js`), `.stl`/`.obj`/`.ply`/`.3mf`/`.glb`/`.gltf`/`.amf`/`.dae`, `.off`, `.svg`, `.dxf`, or `.scad` — convert to binary STL in one click or import into OpenSCAD.
- **Accounts, Versions, Explore & Remix:** bcrypt/session auth, immutable parent-linked version history with side-by-side **Compare** diffs and restore, public **Explore** gallery with search/pagination, and **Remix** (cloning projects, images, and CAD assets with origin attribution). Private projects return `404` to non-owners.

---

## 2. Tech Stack & Database

- **Frontend:** React 18 + React Router 6 + Vite 6 + TypeScript (`strict`), Three.js / `@react-three/fiber`, CodeMirror, `@lofcz/openscad-wasm` and `occt-import-js` Web Workers (`api/` & `lib/` → `contexts/` & `hooks/` → `components/` → `pages/`).
- **Backend:** Express JSON API in TypeScript (`routes/` → `controllers/` → `models/` & `services/`), raw `pg` parameterized SQL, `connect-pg-simple` sessions, CSRF guard, rate limiting, SSRF DNS-pinned upstream AI fetches, and AES-256-GCM key encryption.
  - Only four raw-byte GET routes return binary data (`/api/images/:imageId`, `/api/versions/:versionId/thumbnail`, `/api/cad-assets/:cadAssetId`, `/api/cad-assets/:cadAssetId/thumbnail`); all other routes return JSON.
- **PostgreSQL (`server/migrations/001`–`009`):** `users`, `session`, `user_ai_settings`, `user_mesh_ai_settings`, `projects`, `versions`, `images`, `version_images`, `cad_assets`, `version_cad_assets`, and `ai_requests`.
- **Prerequisites:** **Node.js 22+** and local **PostgreSQL** (no Docker or system CAD binaries).

---

## 3. Setup & Running Locally

> [!NOTE]
> **API keys for grading:** I will email you a **Venice AI** key (OpenSCAD LLM) and a **Meshy** key (Organic 3D). Paste them in **/settings** (§4). All non-AI features work without any key.

1. **Create `.env` from the template:**
   ```bash
   cp .env.example .env
   ```
   Set `DATABASE_URL` (e.g. `postgres://postgres:postgres@localhost:5432/printsmith`), a random `SESSION_SECRET`, and a 64-hex-char `ENCRYPTION_KEY`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # SESSION_SECRET
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # ENCRYPTION_KEY
   ```
   *(Optional: set a separate `TEST_DATABASE_URL` if running automated tests.)*

2. **Install and migrate (also pre-seeds demo data):**
   ```bash
   npm install
   npm run migrate
   ```
   `npm run migrate` auto-creates the `printsmith` database, applies all migrations, and idempotently seeds the `demo` account plus 4 public sample projects (in non-production mode; `npm run seed` also works standalone).

3. **Start the app (two terminals):**
   ```bash
   npm run server-dev    # Express API on http://localhost:3000
   npm run client-dev    # Vite SPA on http://localhost:5173 (proxies /api -> :3000)
   ```

### Accounts & Logging In

- **Pre-seeded demo account (ready right after `npm run migrate`):** Opening `http://localhost:5173` redirects to `/login`. Sign in with **`demo`** / **`demo-password-123`** to explore 4 pre-loaded public sample projects showcasing each workflow offline: **Mountain Sunset Lithophane**, **Adjustable Phone Stand**, **Snap-Fit Storage Box**, and **Sculpted Owl Figurine** (organic 3D mesh).
- **Create a new account:** Click **Sign up** (`/signup`), enter any username (**3–30 characters**, case-sensitive) and password (**≥ 8 characters**, no email required), and you're logged in immediately.
- **Public & multi-user testing:** `/explore` and public projects work logged out (including **Customize & Download**). Log out and sign up a second user to test **Remix** or private-project `404` isolation.

---

## 4. AI Provider Setup (`/settings`)

Non-AI tools (lithophanes, image editor, manual OpenSCAD, CAD upload/conversion, 3D preview/tools, Explore, Remix) need no API key.

- **OpenSCAD LLM — Venice AI (OpenAI-compatible, key emailed):** Venice AI exposes a standard **OpenAI-compatible API** (`https://api.venice.ai/api/v1`) using standard `/chat/completions` and `/models` endpoints (no Venice SDK). Open **/settings**, click **Venice AI**, paste the emailed key, click **Save Settings** → **Test Connection**, then **Load Available Models** (models tagged **`Vision`** support sketches, viewport snapshots, and the 3D Laser Pointer).
  - *Alternative:* click **OpenAI-Compatible** to clear Base URL & Model and enter any OpenAI-compatible `/v1` endpoint and key.
- **Organic 3D — Meshy API (key emailed):** In the **Organic 3D Mesh Provider** card, click **Meshy API** (`https://api.meshy.ai`), paste the emailed key, click **Save Settings** → **Test Connection**, then use the **Organic 3D** tab in any project. *(**Tripo3D API** is also supported.)*
- **Key Security:** Keys are encrypted at rest with **AES-256-GCM**, decrypted only inside server-side SSRF-checked requests, never logged, and never sent back to the browser (only `hasKey` / `keyLast4`). Changing provider or origin requires re-entering the key.

---

## 5. Verification & Test Commands

| Command | Purpose |
|---|---|
| `npm run typecheck` | Strict `tsc --noEmit` (0 errors) |
| `npm run lint` | ESLint across `client` and `server` (0 errors) |
| `npm run build` / `npm start` | Production Vite build (`dist/`) / production Express server |
| `npm test` | **389 tests / 97 suites** (`server/tests/*.test.ts`) against `TEST_DATABASE_URL` |
| `npm run test:e2e` | **12-journey** Playwright Chromium E2E suite (`server/e2e/smoke.ts`; run `npx playwright install chromium` once) |

---

## 6. AI Use Statement

Per the course AI policy and [PROPOSAL.md](PROPOSAL.md):

- **Tools & Workflow:** Built with **Antigravity CLI** and **OpenCode**, orchestrated via a custom reusable multi-agent **`factory` skill** included in this repo at [`skills/factory/`](skills/factory/SKILL.md) (with [`CODING_STANDARDS.md`](skills/factory/CODING_STANDARDS.md) and [`scripts/`](skills/factory/scripts/)). Spec-driven living docs (`SPEC.md`, `AGENTS.md`, `ARCHITECTURE.md`) coordinated isolated workers while independent auditor/challenger agents tested each milestone.
- **Verification & TDD:** Automated API, DB, WASM, and browser E2E tests (`npm test`, `npm run test:e2e`) plus strict TypeScript and ESLint gates verified every milestone alongside manual browser review and real 3D prints.
- **In-App AI:** Calls any OpenAI-compatible LLM plus optional 3D diffusion providers; grading keys for Venice AI and Meshy are sent by email (§4).
- **Learning:** OpenSCAD/WASM (`@lofcz/openscad-wasm`), OpenCASCADE WASM (`occt-import-js`), Three.js/R3F, 3D diffusion APIs, and AES-256-GCM secret storage in Node.
