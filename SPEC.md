# PrintSmith — Technical Specification (v1.0)

> **Status:** All decisions locked (2026-12-05). Ready to implement. Derived from `PROPOSAL.md` (the approved scope record).
> This spec must not contradict the proposal. Anything that goes beyond it is marked **Stretch**.
>
> **How to read decision markers**
> - 🔒 **Locked**: fixed by the proposal or course rubric. Do not change.
> - 🟦 **D-xx (Owner: Student)**: product, taste, or course-specific choice. The student decides.
> - ✅ **Decided**: the owner has confirmed it. Build exactly this.
> - 🟨 **D-xx (Owner: Reviewer)**: technical choice. The reviewing model should confirm or override it, with a reason.
> - Every decision lists a **Recommendation**. If nobody overrides it, the recommendation is what gets built.

---

## 0. Decision Register

| ID | Topic | Owner | Recommendation / Decision | Section |
|---|---|---|---|---|
| D-00 | Language | Student | ✅ TypeScript everywhere, `strict: true` | §2, §13 |
| D-01 | Final project name | Student | ✅ Keep "PrintSmith" | — |
| D-02 | Auth mechanism | Student | ✅ `express-session` + `connect-pg-simple` (sessions in Postgres) | §5 |
| D-03 | Repo layout | Reviewer | ✅ Single root `package.json`, `client/` + `server/` folders | §2 |
| D-04 | Migration tooling | Student | ✅ Plain numbered `.sql` files + tiny Node runner | §2 |
| D-05 | DB access layer | Student | ✅ Raw `pg` queries (no ORM) | §2 |
| D-06 | Image storage | Reviewer | ✅ `bytea` column in Postgres | §4, §8 |
| D-07 | Where OpenSCAD renders | Reviewer | ✅ Browser, in a Web Worker (`openscad-wasm`) | §9 |
| D-08 | Version history shape | Student | ✅ Linear timeline UI; `parent_version_id` stored | §7 |
| D-09 | What a remix copies | Student | ✅ Only the chosen version + the images it uses | §11 |
| D-10 | Erased pixels in lithophanes | Student | ✅ Treated as thinnest (light passes through), not holes | §8 |
| D-11 | API key display after saving | Reviewer | ✅ Show only "saved, ends in ••••abcd" | §10 |
| D-12 | Grader AI access | Student | ✅ README explains free Gemini key; optional private grading key; Gemini preset in Settings | §10 |
| D-13 | Code panel editable? | Reviewer | ✅ Yes (CodeMirror), "Save as version" button | §12 |
| D-14 | Project thumbnails | Reviewer | ✅ Client snapshots the 3D canvas and uploads PNG | §11 |
| D-15 | Username/email | Student | ✅ Username + password only; no email, no password reset | §5 |
| D-16 | Upload limits | Reviewer | ✅ 10 MB upload; lithophane image downscaled to ≤ 300 px long side | §8 |
| D-17 | `ai_requests` log table | Reviewer | ✅ Include (debugging + meaningful DB use) | §4 |
| D-18 | Image bytes endpoint format | Reviewer | ✅ Binary response with correct `Content-Type` | §6 |
| D-19 | Database creation | Reviewer | ✅ `npm run migrate` creates the DB if missing | §2 |
| D-20 | Seed/demo data | Student | ✅ Seed a demo user with 2–3 public projects | §2 |
| D-21 | Styling approach | Student | ✅ Plain CSS (one global file with CSS variables + per-component CSS files) | §12 |
| D-22 | OpenSCAD libraries (e.g., BOSL2) | Reviewer | ✅ Core: built-ins only. Stretch: bundle BOSL2 | §10 |
| D-23 | Lithophane parameters exposed | Student | ✅ Width, min/max thickness, invert, border width | §8 |
| D-24 | How images are attached to AI prompts | Reviewer | ✅ Each attachment has a role: `reference` or `geometry` | §10 |
| D-25 | Server-side image processing | Reviewer | ✅ None; client canvas does grayscale/resize | §8 |

---

## 1. Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (React SPA, Vite)"]
    UI["Views + hooks"]
    IMG["Canvas image tools"]
    W["Web Worker: openscad-wasm"]
    V["three.js preview"]
  end
  subgraph Server["Express (JSON API)"]
    R["Routes + auth middleware"]
    AI["AI client (OpenAI-compatible)"]
    C["Crypto (AES-256-GCM)"]
  end
  DB[("PostgreSQL")]
  LLM["OpenAI-compatible LLM (Strata / Gemini / OpenAI)"]
  UI -->|"fetch /api/*"| R
  R --> DB
  R --> AI --> LLM
  R --> C
  UI --> W --> V
  IMG -->|"upload PNG"| R
```

- 🔒 React SPA with client-side routing. Express returns JSON only (exception: image bytes, see D-18). PostgreSQL holds all state. **No substitutions.**
- 🔒 No Docker. Postgres is the only dependency that doesn't come from npm.
- The LLM is **only ever called from the server**, because the user's API key must never reach the browser.

## 2. Repo Layout, Scripts, Config

✅ **D-03 (Reviewer):** single root `package.json` (simplest way to support the rubric's four commands from the project root). The alternative is npm workspaces, which adds complexity for no benefit at this size.

```
/PROPOSAL.md  /SPEC.md  /AGENTS.md  /ARCHITECTURE.md  /README.md  /.env.example  /package.json  /vite.config.ts  /tsconfig.json  /eslint.config.mjs
/client/        index.html, src/{main.tsx, App.tsx, api/, lib/, contexts/, hooks/, components/, pages/, workers/, styles/}
/server/        index.ts, app.ts, db.ts, errors.ts, migrate.ts, seed.ts, routes/, controllers/, models/, services/, middleware/
/server/migrations/  001_init.sql, 002_..., (applied in filename order)
/server/tests/
```

🔒 Scripts (must work exactly as written):

| Script | Command |
|---|---|
| `npm install` | standard |
| `npm run migrate` | `tsx --env-file=.env server/migrate.ts` (creates DB if missing per D-19, applies pending migrations, tracked in `schema_migrations`) |
| `npm run client-dev` | `vite` (port 5173, proxies `/api` → `http://localhost:3000`) |
| `npm run server-dev` | `tsx watch --env-file=.env server/index.ts` |
| `npm run seed` *(optional)* | `tsx --env-file=.env server/seed.ts` (D-20) |
| `npm run typecheck` | `tsc --noEmit` (strict; `tsx` and Vite strip types but don't check them) |
| `npm run lint` | `eslint client server` (minimal guardrails: bans explicit `any`, requires `{ }` on `if`, catches unused vars) |
| `npm test` | `tsx --test server/tests/` |

✅ **D-00 (Student):** TypeScript on both client and server with `"strict": true` in `tsconfig.json`. `tsx` (an npm dev dependency) runs the server `.ts` files directly, so the four rubric commands stay unchanged and no build step is needed in development.

✅ **D-04 / D-05 (Student):** plain numbered SQL files + raw `pg` queries. Each query result gets a row `interface`, since strict TypeScript can't check SQL against the schema.
✅ **D-19 (Reviewer):** auto-create the database to reduce grader friction. The alternative is a README step: `createdb printsmith`.
✅ **D-20 (Student):** a seeded demo account (`demo` / documented password) with 2–3 public projects (e.g., a lithophane, a phone stand, a box) lets the grader see Explore populated and test remix without a second account. No AI key needed. *Decide at build time:* separate `npm run seed` vs. running automatically inside `npm run migrate` when the DB is empty (leaning toward the latter, since the rubric only guarantees the four commands); and whether to ship pre-made thumbnails or show placeholders until first render.

**Environment (`.env.example` only; the real `.env` is never committed):**
`DATABASE_URL`, `SESSION_SECRET`, `ENCRYPTION_KEY` (32-byte hex, used for API keys), `PORT=3000`, `AI_TIMEOUT_MS=180000`.

## 3. Domain Concepts

- **Project**: owned by one user, `private` or `public`.
- **Version**: an **immutable** snapshot of a project's OpenSCAD code. The newest version is the "current" one. Restoring an old version creates a *new* version with the same code.
- **Image**: an uploaded or edited picture belonging to a project. Edits never overwrite; they create a new image linked to the image it came from (`derived_from_image_id`).
- **Geometry image**: referenced inside OpenSCAD code as `img_<imageId>.png` (e.g., lithophane via `surface()`).
- **Reference image**: sent to the AI as visual input (e.g., a paper sketch); not used in the geometry.
- **Remix**: a copy of another user's public project version into your own account.

## 4. Data Model (PostgreSQL)

```sql
users (
  user_id        serial PRIMARY KEY,
  username       text NOT NULL UNIQUE,        -- trimmed, 3–30 chars
  password_hash  text NOT NULL,               -- bcrypt
  created_at     timestamptz NOT NULL DEFAULT now()
)

user_ai_settings (                             -- 1:1 with users
  user_id            integer PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  base_url           text NOT NULL,            -- e.g. http://localhost:18080/v1
  model              text NOT NULL,
  api_key_ciphertext text,                     -- AES-256-GCM, base64
  api_key_iv         text,
  api_key_tag        text,
  api_key_last4      text,                     -- D-11
  updated_at         timestamptz NOT NULL DEFAULT now()
)

projects (
  project_id              serial PRIMARY KEY,
  owner_user_id           integer NOT NULL REFERENCES users ON DELETE CASCADE,
  title                   text NOT NULL,
  description             text NOT NULL DEFAULT '',
  visibility              text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','public')),
  remixed_from_version_id integer REFERENCES versions ON DELETE SET NULL,  -- added after versions exists
  published_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
)

versions (
  version_id        serial PRIMARY KEY,
  project_id        integer NOT NULL REFERENCES projects ON DELETE CASCADE,
  parent_version_id integer REFERENCES versions ON DELETE SET NULL,
  version_number    integer NOT NULL,          -- 1,2,3… per project
  scad_code         text NOT NULL,
  source            text NOT NULL CHECK (source IN ('lithophane','ai','manual','restore','remix','image_edit','blank')),
  prompt            text,                      -- user instruction, if any
  thumbnail_png     bytea,                     -- D-14
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, version_number)
)

images (
  image_id              serial PRIMARY KEY,
  project_id            integer NOT NULL REFERENCES projects ON DELETE CASCADE,
  derived_from_image_id integer REFERENCES images ON DELETE SET NULL,
  original_filename     text NOT NULL,
  mime_type             text NOT NULL CHECK (mime_type IN ('image/png','image/jpeg','image/webp')),
  width                 integer NOT NULL,
  height                integer NOT NULL,
  data                  bytea NOT NULL,        -- D-06
  created_at            timestamptz NOT NULL DEFAULT now()
)

version_images (                                -- many-to-many
  version_id integer NOT NULL REFERENCES versions ON DELETE CASCADE,
  image_id   integer NOT NULL REFERENCES images,  -- NO ACTION (default): checked at end of statement
  role       text NOT NULL CHECK (role IN ('geometry','reference')),
  PRIMARY KEY (version_id, image_id, role)        -- an image can be both reference and geometry
)

ai_requests (                                   -- D-17
  ai_request_id  serial PRIMARY KEY,
  user_id        integer NOT NULL REFERENCES users ON DELETE CASCADE,
  project_id     integer NOT NULL REFERENCES projects ON DELETE CASCADE,
  version_id     integer REFERENCES versions ON DELETE SET NULL,  -- version produced, if success
  prompt         text NOT NULL,
  model          text NOT NULL,
  status         text NOT NULL CHECK (status IN ('success','error')),
  raw_response   text,
  error_message  text,
  duration_ms    integer,
  created_at     timestamptz NOT NULL DEFAULT now()
)

session (...)   -- created by connect-pg-simple (D-02)
likes (user_id, project_id, PRIMARY KEY both)   -- Stretch
```

**Integrity rules enforced in route code** (not expressible as plain FKs):
- `version_images.image_id` must belong to the same project as the version.
- `version_number` = previous max + 1 for that project.
- `geometry` rows in `version_images` are **derived by the server** from `img_<id>.png` references in `scad_code` on every version save. The code is the single source of truth.
- An image can't be deleted on its own while any version references it (`NO ACTION`). Deleting a project cascades everything; `NO ACTION` (unlike `RESTRICT`) is checked at the end of the statement, so the cascade succeeds regardless of the order Postgres deletes images and versions.

✅ **D-06 (Reviewer):** `bytea` keeps the zip self-contained (no uploads folder, nothing to clean up) and makes cascade deletes trivial. Cost: larger DB rows. This is acceptable given D-16 limits.

## 5. Authentication & Authorization

✅ **D-02 (Student):** sessions via `express-session` with `connect-pg-simple` (session rows live in Postgres). The cookie is `httpOnly`, `sameSite: 'lax'`. Logout destroys the session row immediately.
✅ **D-15 (Student):** username + password only. No email and no password reset (out of scope).

- Passwords: `bcrypt`, cost 12. Minimum length 8.
- Middleware: `requireAuth` (401 if no session).
- Helpers: `loadOwnedProject(projectId, userId)` (404 if not found *or* not owner) and `loadViewableProject(projectId, userId)` (owner, or `visibility = 'public'`).
- **Private projects return 404 (not 403) to non-owners**, so it isn't revealed that they exist.
- Every query that touches projects/versions/images filters by ownership or visibility.

## 6. REST API

All responses are JSON, except the two image-bytes endpoints (`GET /api/images/:imageId`, `GET /api/versions/:versionId/thumbnail`). Request bodies are JSON, except image/thumbnail uploads (multipart / PNG), which still respond with JSON. Errors: `{ "error": "Human-readable message" }` with an appropriate status (400/401/404/409/413/502/504).

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/auth/signup` | — | `{username, password}` → creates user, logs in → `{user}` |
| POST | `/api/auth/login` | — | → `{user}` / 401 |
| POST | `/api/auth/logout` | ✓ | destroys session |
| GET | `/api/auth/me` | — | `{user}` or `{user: null}` |
| GET | `/api/projects` | ✓ | my projects (title, visibility, latest version number, thumbnail URL) |
| POST | `/api/projects` | ✓ | `{title}` → project + version 1 (`source: 'blank'`) |
| GET | `/api/projects/:projectId` | viewer | project + owner username + remix origin + latest version |
| PATCH | `/api/projects/:projectId` | owner | `{title?, description?, visibility?}` |
| DELETE | `/api/projects/:projectId` | owner | hard delete (cascade) |
| GET | `/api/projects/:projectId/versions` | viewer | list (no code, no thumbnail bytes) |
| GET | `/api/projects/:projectId/versions/:versionId` | viewer | full version incl. code + image list |
| POST | `/api/projects/:projectId/versions` | owner | `{scadCode, source, prompt?, referenceImageIds?}` → new version |
| POST | `/api/projects/:projectId/versions/:versionId/restore` | owner | copy as new version (`source: 'restore'`) |
| PUT | `/api/projects/:projectId/versions/:versionId/thumbnail` | owner | PNG upload (D-14) |
| GET | `/api/projects/:projectId/images` | viewer | image metadata list |
| POST | `/api/projects/:projectId/images` | owner | multipart upload (`multer`, memory) + optional `derivedFromImageId` |
| GET | `/api/images/:imageId` | viewer of its project | raw bytes (D-18) |
| GET | `/api/versions/:versionId/thumbnail` | viewer | raw PNG |
| POST | `/api/projects/:projectId/ai` | owner | `{prompt, referenceImageIds[], geometryImageIds[]}` → new version (§10) |
| POST | `/api/projects/:projectId/remix` | ✓ (public project) | `{versionId}` → new project in my account |
| GET | `/api/explore?search=&page=` | — | public projects, newest first, paginated (20) |
| GET | `/api/settings/ai` | ✓ | `{baseUrl, model, hasKey, keyLast4}` (never the key) |
| PUT | `/api/settings/ai` | ✓ | `{baseUrl, model, apiKey?}` (blank `apiKey` keeps existing) |
| DELETE | `/api/settings/ai/key` | ✓ | remove stored key |
| POST | `/api/settings/ai/test` | ✓ | tiny completion call → `{ok, model, latencyMs}` or error |

✅ **D-18 (Reviewer):** image/thumbnail bytes are served as binary assets. They're fetched by `<img src>` / the render worker; they aren't pages. Alternative: base64 inside JSON (~33% larger, worse caching).

## 7. Versioning Semantics

- Versions are append-only and immutable. "Current" = highest `version_number`.
- A new project's version 1 (`source: 'blank'`) is a short starter so the preview isn't empty:
  ```openscad
  // Describe your part in the prompt box, or upload a photo to make a lithophane.
  cube(10);
  ```
- Every action that changes the model creates a version: lithophane generation, AI edit, manual code save, restore, image edit applied to the model, remix (version 1 of the new project).
- `parent_version_id` = the version the change was based on (normally the previous current; for restore, the restored version).
- ✅ **D-08 (Student):** UI shows a **linear timeline** (newest on top) with source icon, prompt text, timestamp, thumbnail. Clicking previews that version; "Restore" makes it current. A branching tree view is **Stretch** (the data already supports it).

## 8. Images, Editing, and Lithophanes

**Upload:** PNG/JPEG/WebP, ≤ 10 MB (✅ D-16). Stored as-is.

**Editing (client-side canvas, non-destructive):** eraser (brush size slider, undo within the session), crop, brightness/contrast, invert, grayscale. "Save" uploads the result as a **new PNG image** with `derivedFromImageId`. ✅ **D-25:** no server image processing (no `sharp`), so there are no native dependencies.

**Applying an edit to the model:** if the edited image's ancestor is used in the current version's geometry, offer "Use in model". That creates a new version (`source: 'image_edit'`) with `img_<old>.png` replaced by `img_<new>.png`.

**Lithophane generation (no AI):**
1. User picks an image + parameters (✅ D-23): width (mm, default 100), min thickness (0.8 mm), max thickness (3.0 mm), invert (default on: dark = thick), border width (0 = none).
2. Client converts it to grayscale, downscales to ≤ 300 px on the long side (D-16, keeps render time sane), uploads it as a derived PNG.
3. Client generates OpenSCAD from a template and saves it as a version (`source: 'lithophane'`). Sketch:

```openscad
// PrintSmith lithophane (image 42)
width = 100; min_t = 0.8; max_t = 3.0; border = 3;
img_w = 300; img_h = 200;                    // pixel size of img_42.png
scale([width / img_w, width / img_w, (max_t - min_t) / 100])
  surface(file = "img_42.png", invert = true);
translate([0, 0, -min_t]) cube([width, width * img_h / img_w, min_t]);
// + optional border frame
```

✅ **D-10 (Student):** erased (transparent/white) pixels become **minimum thickness** (the client flattens transparency to white before upload). **Stretch:** cutting holes where pixels were erased, or a per-lithophane toggle between "thinnest" and "holes". Neither needs a schema change.
⚠️ **Verify in the Milestone 2 spike:** confirm `surface()` PNG behaviour and the invert/scale math against openscad-wasm before building; adjust the template if needed.

## 9. Rendering & Preview

✅ **D-07 (Reviewer):** render in the **browser** inside a Web Worker using `openscad-wasm` (`npm i openscad-wasm`; `OpenSCAD({noInitialRun: true})`, `FS.writeFile`, `callMain([in, '--enable=manifold', '-o', 'out.stl'])`, `FS.readFile`).
- Before rendering, the worker fetches every `img_<id>.png` referenced in the code (`/api/images/:id`) and writes it into the virtual FS.
- Output STL → three.js `STLLoader` → `@react-three/fiber` canvas with orbit controls, build-plate grid, and dimensions readout (bounding box in mm).
- Compile errors: capture stderr, show it in the code panel; the user can edit or ask the AI "fix this error" (auto-retry is **Stretch**).
- "Download STL" uses the last successful render; filename `<project-title>-v<n>.stl`.
- Why not on the server: the OpenSCAD CLI would be a system install (breaks npm-only setup); running wasm in Node is possible but adds server CPU load. Reviewer may choose server-side validation as Stretch.

## 10. AI Integration

**Provider abstraction:** any **OpenAI-compatible** `POST {baseUrl}/chat/completions`, called with `fetch` from the server (no SDK needed). Per-user settings:

| Example | baseUrl | model |
|---|---|---|
| Student's Strata (dev, via SSH tunnel) | `http://localhost:18080/v1` | `qwen4-35b-a3b-ud-q4_k_xl` (vision-capable) |
| Gemini (grader) | `https://generativelanguage.googleapis.com/v1beta/openai` | e.g. `gemini-2.5-flash` |

- ✅ **D-11:** key encrypted with AES-256-GCM (`node:crypto`, `ENCRYPTION_KEY`); decrypted only inside the request that uses it; never logged, never returned. Only the last 4 characters are shown.
- ✅ **D-12:** README documents getting a free Gemini key (Google AI Studio). Optionally the student privately gives the grader a dedicated, revocable key via Canvas (never in the zip). The Settings page offers a **"Gemini" preset** that fills in `baseUrl` and `model`, so the grader only pastes the key.
- Strata note: the model may be "unloaded", so the first request can be slow. Hence `AI_TIMEOUT_MS` (default 180 s) and a clear "AI is thinking…" UI with cancel.

**Request flow (`POST /api/projects/:projectId/ai`):**
1. Load owned project, current version, user AI settings (400 if no settings).
2. ✅ **D-24:** build messages:
   - **System prompt** (versioned constant in `server/services/aiService.ts`): output exactly one ```` ```openscad ```` block; units mm; built-in modules only (✅ D-22); put tunable parameters at the top with comments; keep `$fn ≤ 96`; only reference geometry images by the given filenames; keep existing geometry unless asked to change it.
   - **User message:** current code + list of available geometry images (`img_<id>.png`, pixel size) + reference images as `image_url` data URLs + the user's prompt.
3. Call the LLM; extract the first `openscad` fenced block (fallback: any fenced block). No block → `502` + logged `ai_requests` error.
4. Save new version (`source: 'ai'`, `prompt`), link reference images (`role: 'reference'`), derive geometry links, write `ai_requests` row.
5. Return the new version; client renders it.

**Request sequence**

```mermaid
sequenceDiagram
  participant U as React Editor
  participant E as Express
  participant D as Postgres
  participant L as LLM
  U->>E: POST /api/projects/7/ai {prompt, imageIds}
  E->>D: load project, current version, AI settings, images
  E->>L: chat/completions (system + code + images + prompt)
  L-->>E: openscad code block
  E->>D: INSERT version, version_images, ai_requests
  E-->>U: new version JSON
  U->>U: render in worker, show preview
```

## 11. Publishing, Explore, Remix

- Toggle private/public on the project. Publishing sets `published_at`; unpublishing hides it from Explore. Existing remixes are unaffected.
- **Explore:** grid of public projects (thumbnail of latest version, title, owner, remix count), title search, pagination.
- **Public project page:** read-only preview, version list, download STL, "Remix" button (if logged in).
- ✅ **D-09 (Student):** remix copies **the chosen version's code + its referenced images** into a new private project owned by the remixer (`source: 'remix'`, `remixed_from_version_id` set; `img_<id>` references rewritten to the new image IDs). History is not copied.
- If the original is deleted, `remixed_from_version_id` becomes NULL → UI shows "Remixed from a deleted project".
- ✅ **D-14:** after a successful render, the client snapshots the canvas (`toDataURL`) and PUTs it as that version's thumbnail. No thumbnail → placeholder icon.
- Likes/favorites: **Stretch**.

## 12. Frontend

**Routes (React Router):**

| Path | View | Access |
|---|---|---|
| `/login`, `/signup` | Auth forms | logged out |
| `/` | Dashboard: my projects, "New project" | logged in |
| `/projects/:projectId` | Editor (owner) / read-only Project page (others, if public) | viewer |
| `/explore` | Public gallery | anyone |
| `/settings` | AI settings + test connection | logged in |

**Editor layout:** left = image panel (uploads, image editor, lithophane form); center = 3D preview + download; right = prompt box (with image attach + role picker) and version timeline; bottom drawer = code panel (✅ D-13: CodeMirror, editable, "Save as version").

**Structure (Layered / MVVM-style, one-way imports `api/ & lib/ → contexts/ & hooks/ → components/ → pages/`):**
- API clients (`client/src/api/`): pure TypeScript HTTP clients (`httpClient.ts`, `authApi.ts`, `projectsApi.ts`, `versionsApi.ts`, `imagesApi.ts`, `aiSettingsApi.ts`). The only place `fetch()` lives; throws typed `ApiError`s and exports shared response interfaces. Zero React.
- Deep browser modules (`client/src/lib/`): React-free classes/modules (`OpenScadRenderer`, `ImageCanvasSession`, `LithophaneGenerator`).
- Contexts & Hooks: `AuthContext` (exports `useAuth`, `User`), `useProjects`, `useProject(projectId)` (project + versions, exposes named actions like `restoreVersion`), `useImages(projectId)`, `useAiSettings`, `useOpenScad` (thin hook over `OpenScadRenderer`). All client code is `.tsx`/`.ts` (D-00).
- Components: `ImageEditor`, `LithophaneForm`, `PromptPanel`, `ModelPreview`, `VersionTimeline`, `CodePanel`, `ProjectCard`, `PublishToggle`, `RemixButton`, `ErrorBanner`. Pages stay ~50–100 lines.
- ✅ **D-21 (Student):** plain CSS: one global stylesheet with CSS variables for the theme, plus a `.css` file next to each component. Native `<input type="range">` sliders, styled.

**Libraries:** `react`, `react-router-dom`, `three`, `@react-three/fiber`, `@react-three/drei`, `openscad-wasm`, `@uiw/react-codemirror` (or `codemirror`). Server: `express`, `express-session`, `connect-pg-simple`, `pg`, `bcrypt`, `multer`. Dev: `typescript`, `tsx`, `eslint`, `typescript-eslint`, `supertest`, `@types/*` for the above.

## 13. Non-Functional Requirements

- **Security:** parameterized SQL only; ownership checks on every route; secrets only in `.env`; API keys encrypted at rest; `express.json({limit: '1mb'})`; upload size/type checks; usernames/titles trimmed and length-limited.
- **Performance:** lithophane images ≤ 300 px; render in a worker (UI never freezes); version list excludes code/thumbnail bytes.
- **Coding style:** TypeScript `strict: true`, zero explicit `any` (`npm run typecheck` and `npm run lint` pass with zero errors). Layered API MVC on the server (`routes → controllers → models & services`), single concrete return types via `AppError` subclasses + centralized error middleware, deep OOP modules tested strictly through public boundaries. Full coding standards and worker rules live in `AGENTS.md` and `ARCHITECTURE.md`.

## 14. Testing & Verification

- **API tests** (`node:test` + `supertest`, against a test DB): signup/login/logout; non-owner gets 404 on private project; non-owner can't create versions; restore creates new version; remix copies images and rewrites references; AI settings never return the key; AI route with a mocked LLM (success + no-code-block error).
- **Manual checklist** (in README): each core feature end-to-end in the browser, including from a fresh `npm install` + `npm run migrate`.
- **Physical check:** print at least one lithophane and one AI-generated part to confirm the STLs are valid.
- **AI-written code:** student reviews every diff and must be able to explain every file (course requirement).

## 15. Build Order (Milestones)

1. Scaffold, `.env.example`, migrate runner, `001_init.sql`, auth (signup/login/me/logout) + Auth pages.
2. Projects CRUD, versions (blank, manual save, list, restore), code panel, worker render, preview, STL download.
3. Images: upload, image editor (eraser first), lithophane generator, geometry-image derivation.
4. AI settings (encryption, test connection), AI generate/modify route, prompt panel with image roles.
5. Publish/Explore/public page/remix, thumbnails.
6. Seed data, README (from PROPOSAL), tests green, `npm run typecheck` clean, polish, fresh-clone run-through.
7. Stretch (in priority order): auto-retry on compile error → likes → branching history view → hole cutouts in lithophanes → curved lithophanes → BOSL2 → Meshy mesh generation.

## 16. Risks & Resolutions

1. **openscad-wasm + `surface()` with PNG:** ⚠️ open; verify in the Milestone 2 spike that it works in the wasm build and check render time at 300 px. Fallback: generate the lithophane mesh directly in JS (heightmap → STL) and skip OpenSCAD for that path (would weaken cross-compatibility).
2. **Vite + wasm worker bundling:** ⚠️ open; confirm the import/asset setup first thing in Milestone 2.
3. **Local model quality:** the Qwen model may produce invalid OpenSCAD more often than hosted models. Mitigation: few-shot examples in the system prompt if needed; user can edit code or ask the AI to fix the error.
4. **Large data URLs to the LLM:** ✅ resolved; reference images are downscaled client-side to ≤ 1024 px on the long side before upload.
5. **Session store table creation:** ✅ resolved; the `session` table is created in `001_init.sql`, so `npm run migrate` is the only setup step (`connect-pg-simple` table auto-creation stays off).
6. **Circular FK** (`projects.remixed_from_version_id` → `versions` → `projects`): ✅ resolved; add the constraint with `ALTER TABLE` after both tables exist.
7. **Binary image endpoints vs. "server returns JSON":** ✅ resolved; only `GET /api/images/:imageId` and `GET /api/versions/:versionId/thumbnail` return image bytes. Every other endpoint (including image uploads and all errors) returns JSON. Student may optionally confirm with the instructor.
