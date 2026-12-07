# PrintSmith — System Architecture (`ARCHITECTURE.md`)

> Living system map maintained by the Coordinator. Workers read this file before coding and treat it as **read-only**, reporting any boundary or contract changes back to the Coordinator.

---

## 1. System Overview

PrintSmith is a full-stack web application that converts photos, sketches, and plain-English prompts into 3D-printable STL files using OpenSCAD.

```mermaid
flowchart LR
  subgraph Client["React SPA (Vite, TypeScript)"]
    Pages["pages/ (thin screens)"]
    Components["components/ (reusable UI)"]
    Hooks["contexts/ & hooks/ (ViewModels)"]
    Api["api/ (HTTP clients)"]
    Lib["lib/ (OpenSCAD, Canvas, Lithophane)"]
    Worker["workers/openscadWorker.ts"]
  end

  subgraph Server["Express JSON API (TypeScript)"]
    Routes["routes/ (URL + middleware)"]
    Controllers["controllers/ (HTTP adapter)"]
    Models["models/ (Postgres queries)"]
    Services["services/ (Crypto, AI, SCAD)"]
    Err["middleware/errorHandler.ts"]
  end

  DB[("PostgreSQL")]
  LLM["OpenAI-compatible LLM (Strata / Gemini)"]

  Pages --> Components --> Hooks
  Hooks --> Api --> Routes --> Controllers
  Hooks --> Lib --> Worker
  Controllers --> Models --> DB
  Controllers --> Services
  Services --> LLM
  Controllers -. throws AppError .-> Err
```

**Core Constraints:**
- React SPA (Vite + React Router) consuming an Express JSON API backed by PostgreSQL. No Docker; Postgres is the only external system dependency.
- All LLM requests originate from the server so user API keys never reach the browser.
- All 3D OpenSCAD compilation happens client-side inside a Web Worker (`openscad-wasm`) so the UI never freezes and graders do not need a native OpenSCAD install.

---

## 2. Directory & Layer Responsibilities

### Backend — Layered API MVC (`server/`)

Dependencies flow strictly downward: `routes/ → controllers/ → models/ & services/ → db.ts / errors.ts`.

| Path | Role | Allowed / Forbidden |
|---|---|---|
| `server/index.ts` | Bootstraps HTTP server and env config (`PORT`). | Starts listening; imports `createApp` from `app.ts`. |
| `server/app.ts` | Builds and exports Express app (JSON parser, session middleware, routes, centralized error handler). | Accepts optional dependencies (e.g., injected `AiService` fetch for testing) so `supertest` tests run without binding a port. |
| `server/db.ts` | Shared PostgreSQL `Pool` configured from `DATABASE_URL`. | Thin wrapper; no domain queries here. |
| `server/errors.ts` | `AppError` base class + subclasses (`BadRequestError` 400, `UnauthorizedError` 401, `NotFoundError` 404, `ConflictError` 409, `PayloadTooLargeError` 413, `UpstreamError` 502, `GatewayTimeoutError` 504). | Zero Express/DB dependencies. |
| `server/migrate.ts` | Ensures target DB exists, applies pending `server/migrations/*.sql` in lexical order, tracks applied files in `schema_migrations`. | Standalone CLI entry for `npm run migrate`. |
| `server/seed.ts` | Seeds `demo` user with 2–3 public projects (lithophane, phone stand, box). | Uses existing models or standard SQL; no AI key required. |
| `server/middleware/` | `requireAuth.ts` (checks session user → 401), `upload.ts` (`multer` memory storage with 10 MB + MIME checks), `errorHandler.ts` (maps `AppError` and unexpected errors to `{ error }`). | No domain logic or direct SQL. |
| `server/routes/` | Express routers (`authRoutes.ts`, `projectRoutes.ts`, `versionRoutes.ts`, `imageRoutes.ts`, `aiRoutes.ts`, `exploreRoutes.ts`, `settingsRoutes.ts`). | Only maps HTTP verbs/paths + middleware to controller methods. |
| `server/controllers/` | Thin HTTP adapters (`authController.ts`, `projectController.ts`, `versionController.ts`, `imageController.ts`, `aiController.ts`, `exploreController.ts`, `settingsController.ts`). | Reads req params/body/session, calls models/services, sends JSON (or raw image bytes on the two asset endpoints). **Never runs raw SQL.** |
| `server/models/` | Deep Postgres persistence classes (`UserModel`, `ProjectModel`, `VersionModel`, `ImageModel`, `AiSettingsModel`, `AiRequestModel`). | Owns parameterized SQL, row interfaces, ownership/visibility filters, `version_number` increment, `geometry` link derivation, and remix copying. |
| `server/services/` | Deep non-table / external domain classes (`CryptoService`, `ScadParser`, `AiService`). | Hides AES-256-GCM encryption, `img_<id>.png` extraction/rewriting, OpenAI-compatible HTTP calls, and fenced code extraction. |
| `server/migrations/` | Numbered SQL files (`001_init.sql`, ...). | Source of truth for schema, including `session` table and circular FK `ALTER TABLE`. |
| `server/tests/` | Public-boundary `node:test` + `supertest` suites against a test Postgres DB. | Tests routes and deep modules through public interfaces only; never mocks internal models/SQL. |

### Frontend — Layered MVVM-Style (`client/src/`)

Dependencies flow strictly one way: `api/ & lib/ → contexts/ & hooks/ → components/ → pages/`.

| Path | Role | Allowed / Forbidden |
|---|---|---|
| `client/src/api/` | Typed HTTP clients (`httpClient.ts`, `authApi.ts`, `projectsApi.ts`, `versionsApi.ts`, `imagesApi.ts`, `exploreApi.ts`, `aiSettingsApi.ts`). | **The only place `fetch()` lives.** Parses JSON, throws `ApiError`, exports shared API response interfaces. **Zero React imports.** |
| `client/src/lib/` | Deep React-free browser domain modules (`OpenScadRenderer`, `ImageCanvasSession`, `LithophaneGenerator`, `imageUtils.ts`). | Owns Web Worker messaging, STL loading helpers, canvas eraser/crop/brightness/undo stack, grayscale/resize downscaling, and OpenSCAD template generation. **Zero React imports.** |
| `client/src/workers/` | `openscadWorker.ts` — runs `openscad-wasm`, fetches `img_<id>.png` assets into virtual FS, compiles SCAD to STL bytes, captures stderr. | Pure Web Worker script. |
| `client/src/contexts/` | `AuthContext.tsx` (current user session state + `useAuth`). | Thin React context over `authApi`. |
| `client/src/hooks/` | ViewModel hooks (`useProjects`, `useProject`, `useImages`, `useAiSettings`, `useOpenScad`). | Owns async state (`loading`, `error`, data), resets on `projectId` change, exposes named action helpers using functional `setState`. |
| `client/src/components/` | Reusable UI & interactive forms (`ImageEditor`, `LithophaneForm`, `PromptPanel`, `ModelPreview`, `VersionTimeline`, `CodePanel`, `ProjectCard`, `PublishToggle`, `RemixButton`, `ErrorBanner`, `Navbar`). | Self-contained: owns local form inputs, `submitting`/`deleting` double-click guards, and inline error display. Uses `children` for page-specific actions. |
| `client/src/pages/` | Route views (`LoginPage`, `SignupPage`, `DashboardPage`, `ProjectPage`, `ExplorePage`, `SettingsPage`). | Short (~50–100 lines); composes hooks and components. |
| `client/src/styles/` | `global.css` (theme CSS variables, reset, typography) + per-component `.css` files colocated with components/pages. | Plain CSS only. |

---

## 3. Deep Module Contracts

Each deep module exposes a narrow, single-return-type public API and hides its internal complexity. Methods throw `AppError` subclasses on invalid/missing/unauthorized states instead of returning error unions.

### Backend Deep Modules
- **`UserModel` (`server/models/userModel.ts`)**
  - Hides bcrypt hashing (cost 12), username normalization/validation (trimmed, 3–30 chars, no control or zero-width characters; case-sensitive), password validation (≥ 8 chars, ≤ 72 UTF-8 bytes so bcrypt never silently truncates), and duplicate-username conflict detection (pre-check plus Postgres `23505` → `ConflictError` for concurrent signups).
  - Public methods: `createUser(username, password): Promise<User>`, `authenticate(username, password): Promise<User>`, `findById(userId): Promise<User | null>`.
- **`ProjectModel` (`server/models/projectModel.ts`)**
  - Hides ownership/visibility SQL filtering (non-owners receive `NotFoundError` for private projects), starter version 1 creation (`source: 'blank'`), publish timestamps, Explore search/pagination, and remix orchestration.
  - Public methods: `listOwned(userId): Promise<ProjectSummary[]>`, `create(userId, title): Promise<ProjectDetail>`, `getOwned(projectId, userId): Promise<ProjectDetail>`, `getViewable(projectId, viewerUserId): Promise<ProjectDetail>`, `update(projectId, userId, patch): Promise<ProjectDetail>`, `delete(projectId, userId): Promise<void>`, `listPublic(search, page): Promise<ExplorePage>`, `remix(sourceProjectId, versionId, remixerUserId): Promise<ProjectDetail>`.
- **`VersionModel` (`server/models/versionModel.ts`)**
  - Hides immutable append-only versioning (`version_number = max + 1`), automatic `geometry` link derivation via `ScadParser`, verifying all referenced `image_id`s belong to the same project, restore copying, and thumbnail storage.
  - Public methods: `listForProject(projectId): Promise<VersionSummary[]>`, `getById(projectId, versionId): Promise<VersionDetail>`, `getLatest(projectId): Promise<VersionDetail>`, `create(input): Promise<VersionDetail>`, `restore(projectId, versionId): Promise<VersionDetail>`, `saveThumbnail(projectId, versionId, pngBytes): Promise<void>`, `getThumbnail(versionId, viewerUserId): Promise<Buffer>`.
- **`ImageModel` (`server/models/imageModel.ts`)**
  - Hides `bytea` storage, derivation lineage (`derived_from_image_id`), project-scoped access checks, and remix image cloning.
  - Public methods: `listForProject(projectId): Promise<ImageMeta[]>`, `create(input): Promise<ImageMeta>`, `getBinary(imageId, viewerUserId): Promise<ImageBinary>`, `getForProjectByIds(projectId, imageIds): Promise<ImageBinary[]>`.
- **`CryptoService` (`server/services/cryptoService.ts`)**
  - Hides AES-256-GCM key derivation/validation (`ENCRYPTION_KEY`), random IV generation, auth tag handling, and base64 encoding.
  - Public methods: `encrypt(plaintext): EncryptedSecret`, `decrypt(secret): string`.
- **`ScadParser` (`server/services/scadParser.ts`)**
  - Hides regex parsing of `img_<imageId>.png` references inside OpenSCAD code and safe ID rewriting during remixes or image edits.
  - Public methods: `extractGeometryImageIds(scadCode): number[]`, `rewriteImageIds(scadCode, idMap): string`.
- **`AiService` (`server/services/aiService.ts`)**
  - Hides OpenAI-compatible `POST {baseUrl}/chat/completions` payload construction (system prompt, current SCAD code, available geometry image metadata, base64 reference image data URLs), timeout handling (`AI_TIMEOUT_MS`), and fenced `openscad` block extraction.
  - Constructor accepts an optional `fetchFn` so tests can inject a deterministic HTTP double without mocking internals.
  - Public methods: `generateScad(request): Promise<AiGenerationResult>`, `testConnection(config): Promise<AiTestResult>`.

### Frontend Deep Modules
- **`HttpClient` (`client/src/api/httpClient.ts`)**
  - Wraps `fetch()` with `credentials: 'include'`, JSON serialization, and uniform `ApiError(status, message)` throwing.
- **`OpenScadRenderer` (`client/src/lib/openScadRenderer.ts`)**
  - Owns the Web Worker lifecycle, request cancellation/queuing, fetching `img_<id>.png` files referenced in the code, and returning compiled STL `ArrayBuffer` + stderr diagnostics.
- **`ImageCanvasSession` (`client/src/lib/imageCanvasSession.ts`)**
  - Owns non-destructive offscreen canvas editing (eraser brush strokes with undo stack, crop, brightness/contrast, invert, grayscale, flattening transparency to white, downscaling to ≤ 300 px for lithophanes or ≤ 1024 px for AI references) and PNG blob export.
- **`LithophaneGenerator` (`client/src/lib/lithophaneGenerator.ts`)**
  - Pure module turning `(imageId, pixelWidth, pixelHeight, LithophaneParams)` into valid OpenSCAD `surface()` code.

---

## 4. Data Model & Key Invariants

Full column definitions live in [SPEC.md §4](file:///home/admin/Github/final/SPEC.md#L119-L208). Critical architectural invariants:

1. **Circular FK order:** `projects.remixed_from_version_id` → `versions(version_id)` is added via `ALTER TABLE` after both `projects` and `versions` exist in `001_init.sql`.
2. **Immutable versions:** Versions are never edited in place. Restoring a past version creates a *new* version with `source = 'restore'` and `parent_version_id = restoredVersionId`.
3. **Code is the single source of truth for geometry images:** Every version save extracts `img_<id>.png` references from `scad_code` via `ScadParser` and inserts `(version_id, image_id, 'geometry')` rows in `version_images`. All referenced images must belong to the same project.
4. **Dual-role images & safe cascade delete:** `version_images` has `PRIMARY KEY (version_id, image_id, role)` so one image can be both `reference` and `geometry` on a version. `version_images.image_id` uses default `NO ACTION` (not `RESTRICT`) so deleting a project cascades cleanly while standalone image deletion is still blocked if referenced.
5. **Private visibility secrecy:** Unauthorized viewers requesting a private project, its versions, or its images always receive `404 Not Found`.
6. **JSON-only API except two asset GET routes:** Only `GET /api/images/:imageId` and `GET /api/versions/:versionId/thumbnail` return raw image bytes. Every other endpoint (including uploads and all error responses `{ "error": "..." }`) returns JSON.
7. **Session storage:** `connect-pg-simple` uses the `session` table created in `001_init.sql`.

---

## 5. Key Data Flows

### Version Render & Thumbnail Capture (Browser)
1. Editor loads active `VersionDetail` (`scadCode`) via `useProject(projectId)`.
2. `useOpenScad` passes `scadCode` to `OpenScadRenderer`.
3. `OpenScadRenderer` parses `img_<id>.png` filenames, fetches each via `/api/images/:id`, writes them into `openscad-wasm`'s virtual FS inside `openscadWorker.ts`, and compiles with `--enable=manifold`.
4. Compiled STL bytes feed `ModelPreview` (three.js `STLLoader` + `@react-three/fiber`).
5. On successful render for the project owner, `ModelPreview` snapshots the canvas to PNG and uploads via `versionsApi.uploadThumbnail()`.

### AI Generation (`POST /api/projects/:projectId/ai`)
1. `aiController` validates prompt + image IDs and calls `ProjectModel.getOwned`, `VersionModel.getLatest`, `AiSettingsModel.getDecrypted`, and `ImageModel.getForProjectByIds`.
2. `AiService.generateScad` sends system prompt + current SCAD + geometry image dimensions + reference images (data URLs) + user prompt to `{baseUrl}/chat/completions`.
3. On success, `VersionModel.create` saves a new version (`source = 'ai'`, reference links, derived geometry links) and `AiRequestModel.log` records the request metadata (`status = 'success'`).
4. On provider failure or missing code block, `AiRequestModel.log` records `status = 'error'` and `AiService` throws `UpstreamError` (502) or `GatewayTimeoutError` (504).

### Remix (`POST /api/projects/:projectId/remix`)
1. `ProjectModel.remix` verifies the source project is `public` and loads the chosen version + all images linked in `version_images` for that version.
2. Creates a new `private` project owned by the remixer with `remixed_from_version_id` pointing to the source version.
3. Copies each linked image into the new project, builds an `oldImageId -> newImageId` map, rewrites `img_<id>.png` references in `scad_code` via `ScadParser.rewriteImageIds`, and inserts version 1 (`source = 'remix'`).

---

## 6. Milestone & Ownership Map (for `/factory`)

1. **Milestone 1 (Foundation & Auth):** Root config (`package.json`, `tsconfig.json`, `vite.config.ts`, `eslint.config.mjs`, `.env.example`), `001_init.sql`, `migrate.ts`, `db.ts`, `errors.ts`, `app.ts`, `index.ts`, auth middleware/routes/controller/model, client `httpClient`/`authApi`/`AuthContext`, `LoginPage`/`SignupPage`, auth API tests.
2. **Milestone 2 (Projects, Versions & 3D Render Spike):** Spike `openscad-wasm` PNG `surface()` + Vite worker first; then project/version routes/controllers/models, `ScadParser`, `DashboardPage`, `ProjectPage` skeleton, `CodePanel`, `VersionTimeline`, `OpenScadRenderer` + `openscadWorker.ts`, `ModelPreview` + STL download, project/version API tests.
3. **Milestone 3 (Images & Lithophanes):** Image upload/download routes/controller/model, `ImageCanvasSession`, `ImageEditor` (eraser, crop, brightness/contrast, invert, grayscale), `LithophaneGenerator` + `LithophaneForm`, "Use in model" (`image_edit` version), image/geometry-derivation tests.
4. **Milestone 4 (AI Settings & AI Generation):** `CryptoService`, `AiSettingsModel`, `AiRequestModel`, `AiService`, settings/AI routes & controllers, `SettingsPage` (with Gemini preset + test connection), `PromptPanel` (with `reference`/`geometry` image attachment roles + cancel), mocked-LLM AI tests.
5. **Milestone 5 (Explore, Public Page, Remix & Thumbnails):** Explore & remix routes/controllers, thumbnail upload/fetch, `ExplorePage`, read-only `ProjectPage` mode, `PublishToggle`, `RemixButton`, canvas thumbnail snapshot, remix & visibility tests.
6. **Milestone 6 (Seed, README & Final Audit):** `seed.ts`, `README.md` (derived from `PROPOSAL.md`), full test/typecheck/lint verification, fresh-setup walkthrough.

---

## 7. HTTP & Security Conventions (Established in Milestone 1)

- **Sessions:** `signup` and `login` call `req.session.regenerate()` before setting `userId` (prevents session fixation). `logout` destroys the session row and clears `connect.sid`. `me` destroys a session whose user no longer exists.
- **Errors:** `errorHandler` maps `AppError` subclasses to their status, body-parser `entity.parse.failed` → `400`, `entity.too.large` → `413`, everything else → `500 { "error": "Internal server error" }` (never leaks messages, stacks, or SQL).
- **Tests:** `npm test` runs `server/tests/*.test.ts` serially (`--test-concurrency=1`) against `TEST_DATABASE_URL` (refuses to run if it equals `DATABASE_URL`). Shared helpers live in `server/tests/testDatabase.ts`: `setupTestDatabase()`, `resetDatabase(pool)`, `createTestApp(pool)`. Helper files must not end in `.test.ts`.

---

## 8. API Contracts — Projects & Versions (Milestone 2)

Client (`client/src/api/projectsApi.ts`, `versionsApi.ts`) and server (`projectController`, `versionController`) must match these shapes exactly. All IDs are numbers; all timestamps are ISO strings.

```ts
interface ProjectSummary {        // GET /api/projects → { projects: ProjectSummary[] } (owner only, newest updated first)
  projectId: number; title: string; visibility: 'private' | 'public';
  latestVersionNumber: number; latestVersionId: number; hasThumbnail: boolean; updatedAt: string;
}
interface VersionSummary {        // GET /api/projects/:projectId/versions → { versions: VersionSummary[] } (newest first, no code)
  versionId: number; versionNumber: number; parentVersionId: number | null;
  source: 'lithophane' | 'ai' | 'manual' | 'restore' | 'remix' | 'image_edit' | 'blank';
  prompt: string | null; hasThumbnail: boolean; createdAt: string;
}
interface VersionImageLink { imageId: number; role: 'geometry' | 'reference'; }
interface VersionDetail extends VersionSummary { scadCode: string; images: VersionImageLink[]; }
interface ProjectDetail {         // GET /api/projects/:projectId → { project: ProjectDetail }
  projectId: number; title: string; description: string; visibility: 'private' | 'public';
  ownerUserId: number; ownerUsername: string; isOwner: boolean;
  remixedFromVersionId: number | null; publishedAt: string | null;
  createdAt: string; updatedAt: string; latestVersion: VersionDetail;
}
```

| Method & Path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/projects` | logged in | — | `200 { projects }` |
| `POST /api/projects` | logged in | `{ title }` (trimmed, 1–100 chars) | `201 { project: ProjectDetail }` with version 1 (`source: 'blank'`, starter code from SPEC §7) |
| `GET /api/projects/:projectId` | owner, or anyone if public | — | `200 { project }`; private + non-owner → `404` |
| `PATCH /api/projects/:projectId` | owner | any of `{ title, description, visibility }` | `200 { project }`; setting `public` sets `published_at` if null |
| `DELETE /api/projects/:projectId` | owner | — | `200 { ok: true }` |
| `GET /api/projects/:projectId/versions` | viewer | — | `200 { versions }` |
| `GET /api/projects/:projectId/versions/:versionId` | viewer | — | `200 { version: VersionDetail }`; version not in project → `404` |
| `POST /api/projects/:projectId/versions` | owner | `{ scadCode, source, prompt }` — `source` ∈ `manual`, `lithophane`, `image_edit`; `prompt` string or `null` | `201 { version: VersionDetail }` (`parent_version_id` = previous latest; geometry links derived from `img_<id>.png` in code) |
| `POST /api/projects/:projectId/versions/:versionId/restore` | owner | — | `201 { version }` (`source: 'restore'`, `parent_version_id` = restored version, same code) |

Non-numeric or non-positive `:projectId` / `:versionId` → `404`. Unauthenticated writes → `401`. Non-owner writes on a public project → `404` (same as not found).

---

## 9. API & Client Contracts — Images & Lithophanes (Milestone 3)

Established M1+M2 updates: `requireAuth` is constructed via `createRequireAuth(userModel)` in `server/app.ts`; `VersionModel` exposes `createStarterVersion(db, projectId, scadCode)` for atomic project creation; `ScadParser` and `OpenScadRenderer` share the same comment-aware, path-anchored, 32-bit-bounded `img_<id>.png` extractor.

### Image REST API (`server/routes/imageRoutes.ts`, `server/controllers/imageController.ts`, `server/models/imageModel.ts`, `server/middleware/upload.ts`)

```ts
interface ImageMeta {
  imageId: number;
  projectId: number;
  derivedFromImageId: number | null;
  originalFilename: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
  url: string;          // "/api/images/<imageId>"
  createdAt: string;
}
```

| Method & Path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/projects/:projectId/images` | viewer (owner or public) | — | `200 { images: ImageMeta[] }` (newest first; private + non-owner → `404`) |
| `POST /api/projects/:projectId/images` | owner (`requireAuth` + `projectModel.getOwned`) | `multipart/form-data`: `file` (PNG/JPEG/WebP, ≤ 10 MB via `multer` memory storage), optional `derivedFromImageId` (positive 32-bit int belonging to same project), `width` & `height` (validated positive ints, OR read from PNG/JPEG/WebP binary header on server — **server MUST validate magic bytes and extract true pixel width/height from the image binary header so spoofed MIME/dimensions are impossible!**) | `201 { image: ImageMeta }` (always JSON!) |
| `GET /api/images/:imageId` | viewer of its project | — | `200` raw binary bytes with `Content-Type: <mime_type>` and `Cache-Control: private, max-age=3600` (private + non-owner or invalid ID → `404` JSON `{ error }`) |

**Validation & Security Rules:**
- `multer` memory storage with `limits: { fileSize: 10 * 1024 * 1024 }`; map `MulterError('LIMIT_FILE_SIZE')` → `413 PayloadTooLargeError`.
- Inspect the uploaded buffer's **magic bytes** to verify true format (`image/png`, `image/jpeg`, or `image/webp`) and parse actual `(width, height)` directly from the image header (reject corrupted/non-image files with `400 BadRequestError` and zero/oversized dimensions `> 16384` with `400`).
- Reject NUL bytes / control characters in `originalFilename` (sanitize/trim to 1–255 chars).
- If `derivedFromImageId` is provided, verify it is a valid positive 32-bit int and exists in `images` for the **same `projectId`** (else `400 BadRequestError`).
- `GET /api/images/:imageId` checks `projectModel.getViewable(image.projectId, viewerUserId)` (returns `404` JSON if image missing or project private to non-owner).

### Client Deep Module Contracts (Slice 3B → consumed by Slice 3C)

- `client/src/api/imagesApi.ts` (ZERO React imports):
  - Exports `ImageMeta` and `imagesApi` with `list(projectId: number): Promise<ImageMeta[]>`, `upload(projectId: number, file: Blob, filename: string, derivedFromImageId: number | null): Promise<ImageMeta>`.
- `client/src/lib/imageUtils.ts` (ZERO React imports):
  - Exports `downscaleImageFile(file: File, maxLongSide: number): Promise<Blob>` (caps uploads to ≤ 1024 px for general/reference uploads while preserving aspect ratio; outputs PNG/JPEG).
  - Exports `prepareLithophaneImage(imageSource: Blob | HTMLImageElement | HTMLCanvasElement, maxLongSide: number): Promise<{ pngBlob: Blob; width: number; height: number }>` (flattens transparency onto solid white `#ffffff`, converts to grayscale, downscales long side to ≤ `maxLongSide` (default 300), returns PNG `Blob` + pixel dimensions).
- `client/src/lib/imageCanvasSession.ts` (ZERO React imports):
  - Exports `ImageAdjustments` (`brightness: number`, `contrast: number`, `invert: boolean`, `grayscale: boolean`), `CropRect` (`x: number`, `y: number`, `width: number`, `height: number`), and `ImageCanvasSession` class:
    - Constructed from an `HTMLImageElement` or `ImageBitmap`.
    - Supports `beginEraseStroke(x, y, brushRadius)`, `continueEraseStroke(x, y, brushRadius)`, `endEraseStroke()`, `undo(): boolean`, `canUndo(): boolean`, `setAdjustments(adj: ImageAdjustments)`, `applyCrop(rect: CropRect)`, `reset()`, `renderToCanvas(target: HTMLCanvasElement): void`, `exportPngBlob(): Promise<Blob>`, `getDimensions(): { width: number; height: number }`.
    - Erased pixels draw transparent on the working mask and flatten to solid white (`#ffffff`) on export/display over a checkerboard or white preview so lithophanes treat erased areas as thinnest (D-10).
- `client/src/lib/lithophaneGenerator.ts` (ZERO React imports):
  - Exports `LithophaneParams` (`widthMm: number`, `minThicknessMm: number`, `maxThicknessMm: number`, `invert: boolean`, `borderWidthMm: number`) and `generateLithophaneScad(imageId: number, pixelWidth: number, pixelHeight: number, params: LithophaneParams): string`.
  - MUST use the verified Milestone 2 spike formula from `AGENTS.md` Pitfall #5:
    - For `invert = true`: `translate([0, 0, min_t]) scale([width / (img_w - 1), depth / (img_h - 1), (max_t - min_t) / 100]) translate([0, 0, 100 - 100 / 255]) surface(file = "img_<id>.png", invert = true);` unioned with `cube([width, depth, min_t]);`
    - For `invert = false`: `translate([0, 0, min_t]) scale([width / (img_w - 1), depth / (img_h - 1), (max_t - min_t) / 100]) surface(file = "img_<id>.png", invert = false);` unioned with `cube([width, depth, min_t]);` (note: in OpenSCAD `surface(invert = false)` spans `[-1, 100]`, so clipping or offsetting z by `+0` keeps relief `>= min_t` and `<= max_t` cleanly when base cube covers `[0..min_t]`).
    - When `borderWidthMm > 0`, adds a solid outer border frame of thickness `max_t` around the plate (`difference() { cube([width + 2*border, depth + 2*border, max_t]); translate([border, border, -0.1]) cube([width, depth, max_t + 0.2]); }` with the relief translated by `[border, border, 0]`).
    - Validates inputs (`pixelWidth >= 2`, `pixelHeight >= 2`, `widthMm > 0`, `minThicknessMm > 0`, `maxThicknessMm > minThicknessMm`, `borderWidthMm >= 0`).
- `client/src/hooks/useImages.ts`:
  - Exports `useImages(projectId: number | null)` returning `{ images, loading, error, uploadImage, refresh }` (resets on `projectId` change, race-guarded, functional `setState`).

---

## 10. API & Client Contracts — AI Settings & AI Generation (Milestone 4)

### AI Settings & Generation REST API (`server/routes/settingsRoutes.ts`, `server/routes/aiRoutes.ts`)

```ts
interface AiSettingsSummary {     // GET /api/settings/ai → { settings: AiSettingsSummary | null }
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyLast4: string | null;        // NEVER return plaintext or ciphertext API key!
  updatedAt: string;
}

interface AiTestResult {          // POST /api/settings/ai/test → { result: AiTestResult }
  ok: true;
  model: string;
  latencyMs: number;
}

interface AiGenerateInput {       // POST /api/projects/:projectId/ai
  prompt: string;                 // trimmed, 1..4000 chars, no NUL bytes
  referenceImageIds: number[];    // optional/empty array, unique positive 32-bit ints belonging to project (max 6)
  geometryImageIds: number[];     // optional/empty array, unique positive 32-bit ints belonging to project (max 10)
}
// Response: 201 { version: VersionDetail } (source: 'ai', prompt stored, reference links in version_images role='reference', geometry links derived from scad_code via ScadParser)
```

| Method & Path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/settings/ai` | logged in (`requireAuth`) | — | `200 { settings: AiSettingsSummary \| null }` |
| `PUT /api/settings/ai` | logged in (`requireAuth`) | `{ baseUrl: string, model: string, apiKey: string }` (trim `baseUrl` & `model`; strip trailing slash on `baseUrl`; validate `http://` or `https://` URL; `model` 1..200 chars; blank `apiKey` keeps existing stored key; non-blank `apiKey` encrypts via AES-256-GCM and stores `keyLast4 = trimmedKey.slice(-4)`) | `200 { settings: AiSettingsSummary }` |
| `DELETE /api/settings/ai/key` | logged in (`requireAuth`) | — | `200 { settings: AiSettingsSummary \| null }` (clears ciphertext/iv/tag/last4; keeps `baseUrl` & `model` if row exists) |
| `POST /api/settings/ai/test` | logged in (`requireAuth`) | — | `200 { result: AiTestResult }` (tiny completion call `max_tokens: 16`; 400 if settings unconfigured; 502 on upstream failure; 504 on timeout) |
| `POST /api/projects/:projectId/ai` | owner (`requireAuth` + `projectModel.getOwned`) | `AiGenerateInput` | `201 { version: VersionDetail }` (400 if AI settings unconfigured or invalid prompt/image IDs; 404 if project missing/not owned; 502 if LLM errors or returns no fenced code block; 504 on timeout) |

**Security & Logging Invariants:**
- `CryptoService`: AES-256-GCM using 32-byte key parsed from 64-hex-char `ENCRYPTION_KEY` (validates hex length on construction), random 12-byte IV per encrypt, returns `{ ciphertext, iv, tag }` base64 strings; verifies auth tag on decrypt.
- **API keys are NEVER returned in any response and NEVER logged** (not even on error!). Note: local self-hosted endpoints (like Strata) may work without an API key (`hasKey: false`, omit `Authorization` header when no key is stored).
- `AiService`: calls `POST ${baseUrl}/chat/completions` using injectable `fetchFn` (defaults to global `fetch`) with `AbortSignal.timeout(timeoutMs)` (from `AI_TIMEOUT_MS`, default `180000`). Extracts the first ```` ```openscad ```` fenced code block (fallback: first generic ```` ``` ```` fenced block).
- Every `POST /api/projects/:projectId/ai` attempt (both `'success'` and `'error'`) inserts a row into `ai_requests` (`user_id`, `project_id`, `version_id`, `prompt`, `model`, `status`, `raw_response`, `error_message`, `duration_ms`).
- `createApp(options)` accepts `{ pool, sessionSecret, encryptionKey, aiTimeoutMs, aiFetch }` (with `aiFetch` optional only for tests, or passed explicitly in `index.ts` and `testDatabase.ts` to obey zero speculative optional params!).

---

## 11. API & Client Contracts — Publish, Explore, Remix & 3D Thumbnails (Milestone 5)

### Explore, Remix & Thumbnail REST API (`server/routes/exploreRoutes.ts`, `projectRoutes.ts`, `versionRoutes.ts`, `thumbnailRoutes.ts`)

```ts
type RemixOrigin =
  | {
      status: 'available';
      projectId: number;
      projectTitle: string;
      ownerUsername: string;
      versionId: number;
      versionNumber: number;
    }
  | {
      status: 'deleted';
    };

// Extended on ProjectDetail (GET /api/projects/:projectId, POST /api/projects, PATCH, POST /remix):
// remixedFrom: RemixOrigin | null;

interface ExploreProjectSummary {
  projectId: number;
  title: string;
  description: string;
  ownerUsername: string;
  latestVersionId: number;
  latestVersionNumber: number;
  hasThumbnail: boolean;
  remixCount: number;
  publishedAt: string | null;
  updatedAt: string;
}

interface ExploreResponse {       // GET /api/explore?search=&page=
  projects: ExploreProjectSummary[];
  page: number;
  pageSize: number;               // 20
  totalCount: number;
  totalPages: number;
}

interface ThumbnailUploadResult { // PUT /api/projects/:projectId/versions/:versionId/thumbnail
  ok: true;
  versionId: number;
  hasThumbnail: true;
}
```

| Method & Path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/explore?search=&page=` | public | `search` (optional trimmed string, ≤ 100 chars, escape `%`/`_`/`\` for `ILIKE` on `title`), `page` (optional positive int, default `1`; invalid → `400`) | `200 ExploreResponse` (public projects only, ordered by `COALESCE(published_at, created_at) DESC, project_id DESC`, `pageSize = 20`, includes `remixCount`) |
| `POST /api/projects/:projectId/remix` | logged in (`requireAuth`) | `{ versionId: number }` (positive 32-bit int belonging to `:projectId`; `:projectId` MUST be `visibility = 'public'`, else `404`) | `201 { project: ProjectDetail }` (new private project owned by caller with `remixed_from_version_id = versionId`, version 1 `source: 'remix'`, copied images, `img_<id>.png` rewritten via `ScadParser.rewriteImageIds`, copied thumbnail if present) |
| `PUT /api/projects/:projectId/versions/:versionId/thumbnail` | owner (`requireAuth` + owned project + version belongs to project) | `multipart/form-data` field `thumbnail` (PNG ≤ 2 MB, verified via `inspectImageBuffer`: `mimeType === 'image/png'`, `width <= 2048`, `height <= 2048`; >2 MB → `413`, non-PNG/corrupt → `400`) | `200 ThumbnailUploadResult` (JSON) |
| `GET /api/versions/:versionId/thumbnail` | viewer (public project or owner; private non-owner → `404` JSON) | — | `200` raw PNG bytes (`Content-Type: image/png`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=60`); `404` JSON if version/project inaccessible or `thumbnail_png IS NULL` |

**Remix & Attribution Invariants:**
- **Atomic remix transaction:** Copy the source version's linked images (`version_images` both `'geometry'` and `'reference'`), insert the new private project (`title` derived from source title, e.g. `${sourceTitle} (Remix)` capped at 100 chars; `description` copied; `visibility = 'private'`), rewrite `scad_code` via `ScadParser.rewriteImageIds(scadCode, oldToNewIdMap)`, insert version 1 (`source: 'remix'`, `parent_version_id: null`, `prompt: null`, copying `thumbnail_png` if present), copy `'reference'` links using mapped IDs, and derive `'geometry'` links from rewritten `scad_code` via `ScadParser.extractGeometryImageIds`.
- **Deleted / unpublished original attribution (zero existence leakage):**
  - When `projects.remixed_from_version_id` is non-null: join the source version + source project + owner. Return `{ status: 'available', projectId, projectTitle, ownerUsername, versionId, versionNumber }` ONLY if the source project is `visibility = 'public'` or owned by `viewerUserId`. If the source project was later unpublished (`private` to non-owner), return `{ status: 'deleted' }` so private titles/existence are never leaked.
  - When `projects.remixed_from_version_id` is `NULL`: check whether this project's `version_number = 1` has `source = 'remix'`. If yes, return `{ status: 'deleted' }` (UI displays `"Remixed from a deleted project"`); otherwise return `null`.

**Client Contracts (Milestone 5):**
- `client/src/api/exploreApi.ts` (ZERO React imports): exports `ExploreProjectSummary`, `ExplorePageResult`, and `exploreApi.list(search: string, page: number): Promise<ExplorePageResult>`.
- `client/src/api/projectsApi.ts`: extend `ProjectDetail` with `remixedFrom: RemixOrigin | null` (export `RemixOrigin`), add `projectsApi.remixProject(projectId: number, versionId: number): Promise<ProjectDetail>`.
- `client/src/api/versionsApi.ts`: add `versionsApi.uploadThumbnail(projectId: number, versionId: number, pngBlob: Blob): Promise<void>` (multipart `FormData` with field `thumbnail`) and helper `getVersionThumbnailUrl(versionId: number): string`.
- `client/src/components/ModelPreview.tsx`: accept `onRenderThumbnail: ((pngBlob: Blob) => void) | null` (or capture callback) — after a successful STL compile and mesh frame render on the `<Canvas gl={{ preserveDrawingBuffer: true }}>`, capture a PNG snapshot (downscaled to ≤ 640×480 via an offscreen canvas so uploads stay tiny) and invoke the callback once per rendered version when owner is viewing a version without a thumbnail (or after render settles).
- `client/src/components/PublishToggle.tsx`, `RemixButton.tsx`, `ProjectCard.tsx`, `VersionTimeline.tsx`, `ExplorePage.{tsx,css}`:
  - `ExplorePage` (`/explore`, publicly accessible in `App.tsx`) displays search input, 20-per-page pagination, and cards with thumbnail (or placeholder icon), title, owner username, and remix count.
  - `ProjectHeader` uses `PublishToggle` (for owner) and `RemixButton` (for logged-in viewers on public projects, remixing `selectedVersionId` and navigating to `/projects/<newProjectId>`), plus displays the remix attribution line (`Remixed from <title> by <owner>` link when `available`, or `"Remixed from a deleted project"` when `deleted`).
  - `ProjectCard` and `VersionTimeline` render `<img src={getVersionThumbnailUrl(versionId)} ... />` when `hasThumbnail` is true, falling back cleanly to the placeholder icon if absent or on `onError`.

---

## 12. API & Client Contracts — Multi-Format CAD Upload & STL Conversion (Milestone 7)

### Supported Formats (Verified in Milestone 7 Spike)
- **B-Rep CAD → Binary STL** (via lazy `occt-import-js@0.0.23` Web Worker, `{ linearUnit: 'millimeter' }`): `.step`, `.stp`, `.iges`, `.igs`, `.brep` → stored as canonical `cad_<id>.stl`.
- **3D Meshes → Binary STL** (via bundled `three@0.169.0` loaders + `STLExporter({ binary: true })`): `.stl` (binary & ASCII), `.obj`, `.ply`, `.glb`, `.gltf` + main-thread `DOMParser` loaders `.3mf`, `.amf`, `.dae` → stored as canonical `cad_<id>.stl`. Optional client-side scale (`1x mm`, `25.4x in→mm`, `1000x m→mm`) & `Y-up → Z-up` conversion.
- **Native OpenSCAD 3D/2D/Source:** `.off` (stored as `cad_<id>.off`), `.svg` (stored as `cad_<id>.svg`, `linear_extrude` + `dpi = 96`), `.dxf` (stored as `cad_<id>.dxf`, `linear_extrude`), `.scad` (direct UTF-8 OpenSCAD source import as a new `'cad_import'` version).
- **Direct STL Converter:** Any 3D mesh/B-Rep upload can be downloaded directly as a normalized binary `.stl` immediately in the browser (no server round-trip required for download-only conversion).

### Database Migration (`server/migrations/003_cad_assets.sql`)
- `cad_assets`: `cad_asset_id serial PRIMARY KEY`, `project_id integer NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE`, `original_filename text NOT NULL`, `source_format text NOT NULL`, `stored_format text NOT NULL CHECK (stored_format IN ('stl', 'svg', 'dxf', 'off'))`, `mime_type text NOT NULL`, `triangle_count integer NOT NULL`, `bbox_min_x/y/z`, `bbox_max_x/y/z`, `size_x/y/z` `double precision NOT NULL`, `data bytea NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`.
- `version_cad_assets`: `(version_id integer NOT NULL REFERENCES versions(version_id) ON DELETE CASCADE, cad_asset_id integer NOT NULL REFERENCES cad_assets(cad_asset_id), PRIMARY KEY (version_id, cad_asset_id))`. Migration `004_defer_asset_fks.sql` alters both `version_cad_assets_cad_asset_id_fkey` and `version_images_image_id_fkey` to `DEFERRABLE INITIALLY DEFERRED` so cascading `DELETE FROM projects` succeeds regardless of PostgreSQL RI trigger lexicographical OID ordering while still blocking standalone deletion of referenced assets.
- Indexes: `idx_cad_assets_project ON cad_assets (project_id)`, `idx_version_cad_assets_asset ON version_cad_assets (cad_asset_id)`.
- Extend `versions.source` CHECK constraint to include `'cad_import'`.

### CAD Asset REST API (`server/routes/cadAssetRoutes.ts`, `server/app.ts`)

```ts
type CadStoredFormat = 'stl' | 'svg' | 'dxf' | 'off';

interface CadAssetMeta {
  cadAssetId: number;
  projectId: number;
  filename: string;             // e.g. 'cad_42.stl'
  originalFilename: string;
  sourceFormat: string;         // e.g. 'step', 'obj', 'stl', 'svg'
  storedFormat: CadStoredFormat;
  triangleCount: number;        // 0 for 2D svg/dxf
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
  byteLength: number;
  createdAt: string;
}

interface VersionCadAssetLink {
  cadAssetId: number;
  filename: string;
  storedFormat: CadStoredFormat;
}
```

| Method & Path | Auth | Request | Response |
|---|---|---|---|
| `GET /api/projects/:projectId/cad-assets` | viewer (owner or public; private non-owner → `404`) | — | `200 { cadAssets: CadAssetMeta[] }` (newest first, no binary bytes) |
| `POST /api/projects/:projectId/cad-assets` | owner (`requireAuth` + pre-multer `verifyCadUploadTarget`) | `multipart/form-data` field `file` (≤ 25 MB, `storedFormat`: `'stl' \| 'svg' \| 'dxf' \| 'off'`, `sourceFormat`: validated extension string) | `201 { cadAsset: CadAssetMeta }` (server validates binary STL/SVG/DXF/OFF and recomputes exact `triangleCount` + bounding box server-side; >25 MB → `413`, invalid → `400`) |
| `GET /api/cad-assets/:cadAssetId` | viewer of its project (checks viewability BEFORE loading `data`; private non-owner → uniform `404 { error: 'CAD asset not found' }`) | — | `200` raw bytes (`Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename="cad_<id>.<ext>"`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=60`) |

**Integrity, Security, Remix & AI Contracts:**
- **Binary asset exception update:** `GET /api/cad-assets/:cadAssetId` joins `GET /api/images/:imageId` and `GET /api/versions/:versionId/thumbnail` as the third raw-byte GET endpoint (always served as `application/octet-stream` + `attachment` + `nosniff` so SVGs can never execute in a browser tab).
- **SVG security (`server/services/cadValidation.ts`):** Reject `<script`, `javascript:`, `<foreignObject`, and inline `on[a-z]+\s*=` handlers; validate UTF-8 + `<svg` root element.
- **STL server-side validation:** Verify `byteLength >= 84`, `1 <= triangleCount <= 500000`, `84 + triangleCount * 50 === byteLength`, finite float32 vertices, recompute `bboxMin/Max/size` server-side.
- **Version derivation (`ScadParser` + `VersionModel`):** `ScadParser.extractGeometryCadAssets(scadCode)` extracts comment-masked, path-anchored `cad_([1-9]\d*)\.(stl|svg|dxf|off)` refs; `VersionModel` verifies each referenced `cadAssetId` belongs to `projectId` AND matches `stored_format`, inserts `version_cad_assets` links, and returns `cadAssets: VersionCadAssetLink[]` on `VersionDetail`. `POST /api/projects/:projectId/versions` accepts `source: 'cad_import'`.
- **Remix (`ProjectModel.remix`):** Copies all `cad_assets` linked via `version_cad_assets` to the new private project, rewrites `cad_<oldId>.<ext>` → `cad_<newId>.<ext>` via `ScadParser.rewriteCadAssetIds`, and links them on remix version 1.
- **AI Generation (`POST /api/projects/:projectId/ai`):** Accepts optional `cadAssetIds?: number[]` (max 6, project-owned); `AiService` lists available `cad_<id>.<ext>` filenames with exact `sizeX × sizeY × sizeZ mm`, `bbox`, and `triangleCount` in the user message so AI can perform accurate Manifold CSG edits; hallucinated `cad_<id>.<ext>` references convert to `502 UpstreamError` + `ai_requests` error log.
- **Browser Rendering (`openScadRenderer.ts` + `openscadWorker.ts`):** Prefetch `cad_<id>.<ext>` via `GET /api/cad-assets/:cadAssetId` alongside `img_<id>.png` and mount both in WASM virtual FS (`FS.writeFile('/' + filename, bytes)`).

---

## 13. API & Client Contracts — Provider Model Picker, 3D/2D Editing Tools & Multi-Color Laser Pointer (Milestone 8)

### Database Migration (`server/migrations/005_ai_usage_tokens.sql`)
- Add nullable token accounting columns to `ai_requests`:
  - `ALTER TABLE ai_requests ADD COLUMN IF NOT EXISTS prompt_tokens integer;`
  - `ALTER TABLE ai_requests ADD COLUMN IF NOT EXISTS completion_tokens integer;`

### Provider Model Discovery & Usage API (`server/routes/settingsRoutes.ts`, `server/controllers/settingsController.ts`)

```ts
interface AiModelOption {
  id: string;
  label: string;
  supportsVision: boolean | null;
}

interface AiUsageEntry {
  aiRequestId: number;
  model: string;
  status: 'success' | 'error';
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  createdAt: string;
}

interface AiUsageSummary {
  totalRequests: number;
  successCount: number;
  errorCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  recent: AiUsageEntry[];
}
```

| Method & Path | Auth | Response |
|---|---|---|
| `GET /api/settings/ai/models` | `requireAuth` | `200 { models: AiModelOption[] }` — calls `GET {savedBaseUrl}/models` server-side with the saved decrypted key (SSRF-checked, `redirect: 'error'`, 2 MB cap, secret-redacted). Strips leading `models/` prefix on `generativelanguage.googleapis.com`; sets `supportsVision` from provider capability metadata (e.g. Venice `model_spec.capabilities.supportsVision`) or known Gemini multimodal families (`null` when unknown). Returns `400` if AI settings are unconfigured. |
| `GET /api/settings/ai/usage` | `requireAuth` | `200 { usage: AiUsageSummary }` — aggregate request & token counts + latest 10 `ai_requests` rows for the signed-in user (no raw responses or error bodies). |

### Enhanced AI Generation Request (`POST /api/projects/:projectId/ai`)
- Optional fields (defaulting to `null` / `[]` when omitted):
  - `viewportSnapshot`: `string | null` — `data:image/png;base64,...` or `data:image/jpeg;base64,...` (max `512 * 1024` decoded bytes, verified via `inspectImageBuffer`). Attached as an `image_url` part in the LLM request.
  - `laserHighlights`: `AiLaserHighlight[]` (max 8 items) — `{ color: 'red' | 'green' | 'blue' | 'yellow', minX, minY, minZ, maxX, maxY, maxZ, centerX, centerY, centerZ, pointCount }` (all finite numbers, `pointCount` positive int, `min <= max`). Injected into the user prompt grouped by color with exact millimeter coordinates (model centered on X/Y, bottom at Z=0).
- **Ancestor-chain prompt history (`VersionModel.getAncestorPrompts`):** Walks `parent_version_id` from `latestVersion.versionId` (max 20 hops, cycle-guarded) collecting up to the 3 most recent non-null prompts on the active branch (oldest → newest), skipping rolled-back/abandoned versions, and passes them to `AiService.generateScad`.
- **Token logging:** `AiService.generateScad` parses optional `usage.prompt_tokens` / `usage.completion_tokens` from provider responses and stores them in `ai_requests`.

### Client Pure Modules (`client/src/lib/` — ZERO React imports)
- `stlPrintStats.ts`: `computeStlPrintStats(geometry)` → `{ volumeCm3, estimatedWeightGrams, triangleCount }`.
- `meshIslands.ts`: `analyzeMeshIslands(geometry)` (connected-component triangle island IDs & counts) + `exportGeometryWithoutIsland(geometry, excludedIslandId)` → canonical binary STL `ArrayBuffer` (rejects deleting the last remaining island).
- `scadParams.ts`: `extractScadParameters(scadCode)` + `updateScadParameter(scadCode, name, value)` for top-level numeric OpenSCAD parameters.
- `scadTransforms.ts`: `applyScadRotate`, `applyScadScale`, `applyScadMirror`, `applyScadPlaneCut` — non-destructive OpenSCAD wrappers preserving variable scoping.
- `imageCanvasSession.ts`: extended with BFS `magicWandErase(x, y, tolerance)` and `drawBrushStroke` (both on the existing Undo stack).

---

## 14. API & Client Contracts — Overhangs, 3D Ruler, Starter Templates & Multi-Format Export (Milestone 9)

### Optional Starter Code on Project Creation (`POST /api/projects`)
- Request body: `{ title: string, scadCode?: string }` (backwards-compatible: omitting `scadCode` uses default `STARTER_SCAD_CODE`).
- Validation: when `scadCode` is provided, must be a non-empty string `<= 100 KB` with no NUL bytes (`400 BadRequestError` otherwise); `VersionModel.createStarterVersion` validates any asset references identically to manual versions (rejecting foreign/nonexistent `img_`/`cad_` refs with `400`).

### Client Pure Modules (`client/src/lib/` — ZERO React imports)
- `printabilityCheck.ts`:
  - `analyzePrintability(geometry: THREE.BufferGeometry): PrintabilityAnalysis` → `{ overhangTriangleCount, totalTriangleCount, overhangPercent, floatingIslandCount, overhangTriangleIndices }`.
  - Flags downward-facing triangles with `nz < -Math.SQRT1_2` (`> 45°` from vertical) whose max vertex Z is `> 0.2 mm` (excluding flat build-plate bottoms), and uses `analyzeMeshIslands` to count disconnected islands with `minZ > 0.2 mm`.
  - `buildOverhangHighlightGeometry(geometry, analysis): THREE.BufferGeometry` returns a non-indexed highlight mesh for rendering bright orange (`#f97316`) overhangs in `PreviewScene`.
- `meshExporter.ts`:
  - `ExportFormat = 'stl' | 'obj' | 'glb'`.
  - `convertGeometryToObj(geometry)` (bundled Three.js `OBJExporter`), `convertGeometryToGlb(geometry)` (bundled Three.js `GLTFExporter` binary mode), and `exportModelFile(stlBytes, geometry, baseFileName, format)` triggering browser downloads cleanly.
- `starterTemplates.ts`:
  - `STARTER_TEMPLATES`: 4 OpenSCAD WASM-verified templates (`Phone Stand`, `Snap-Fit Box`, `Keychain Tag` with `[min:max]` Customize sliders, plus `Import CAD / STL` opening `/projects/<id>?tab=cad`).

### Client 3D Viewport & Dashboard UX
- `ModelPreview` + `PreviewScene`:
  - **`Overhangs`** toggle renders orange overhang overlay (`polygonOffset`, `NOOP_RAYCAST`, properly disposed) + status readout (`X% overhangs (>45°)` / `No steep overhangs`) + automatic amber pill when `floatingIslandCount > 0`.
  - **`Measure`** toggle (mutually exclusive with `Laser` and `Delete Object`) keeps orbit active (`< 4 px` click delta), lets users pick 2 surface points on the mesh, renders cyan pins + 3D dimension line (`NOOP_RAYCAST`, disposed cleanly), and displays Euclidean distance (`mm`) + `ΔX / ΔY / ΔZ` in `MeasureControls`.
  - **Multi-format export:** keeps primary **`Download STL`** button untouched and adds **`OBJ`** and **`GLB`** export buttons (or compact export selector) right alongside it.
- `DashboardPage` + `StarterTemplates` + `AssetsPanel`:
  - Renders 4 one-click starter template cards below `NewProjectForm`; `AssetsPanel` honors `?tab=cad` query parameter on initial project load.

---

## 15. Client Contracts — 3D Creation & Inspection Studio (Milestone 10)

Zero new database migrations or npm dependencies; builds strictly on existing PostgreSQL tables (`projects`, `versions`, `images`, `cad_assets`), bundled Three.js + `fflate`, and `@lofcz/openscad-wasm`.

### Pure Domain Libraries (`client/src/lib/` — ZERO React imports)
- `curvedLithophane.ts`:
  - `LithophaneShape = 'flat' | 'arc' | 'cylinder'`.
  - `generateCurvedLithophaneStl(luminanceGrid: Uint8Array, gridWidth: number, gridHeight: number, options: CurvedLithophaneOptions): ArrayBuffer` — generates watertight canonical binary STL (`84 + triCount * 50`, `<= 500000` tris, finite float32, `minZ === 0`) for freestanding `'arc'` (`60°–240°`, default `120°`) and `'cylinder'` (`360°` hollow lamp) lithophanes with optional top/bottom rims.
- `meshExporter.ts`:
  - Expands `ExportFormat` to `'stl' | 'obj' | 'glb' | '3mf'`.
  - `convertGeometryTo3mf(geometry: THREE.BufferGeometry): Uint8Array` builds a valid `.3mf` ZIP archive (`[Content_Types].xml`, `_rels/.rels`, `3D/3dmodel.model` with `unit="millimeter"`) using bundled `three/examples/jsm/libs/fflate.module.js`.
- `printabilityCheck.ts`:
  - Extends `PrintabilityAnalysis` with `openEdgeCount: number` and `isWatertight: boolean` (derived from quantized directed half-edge pairing across all finite triangles).
- `scadParams.ts`:
  - Extends `ScadParameter` to support `'number' | 'string' | 'boolean' | 'enum'` (`// [a, b, c]` or `// [10:Small, 20:Large]`) while remaining 100% backwards-compatible with existing numeric slider behavior and `updateScadParameter(code, name, nextVal)`.
- `scadTransforms.ts`:
  - Adds `applyScadLayFlat(scadCode, faceNormal)`, `applyScadDropToBed(scadCode, rawMinZ)`, `applyScadResizeToMm(scadCode, currentSize, targetMm, lockAspect)`, `applyScadDrillHole(scadCode, hitPoint, diameterMm, modelBounds)`, and `applyScadTextStamp(scadCode, label, mode, fontSizeMm, depthMm, centerXY, topZ)` — preserving root `use`/`include` and Customize parameters.
- `lineDiff.ts`:
  - `computeLineDiff(oldText: string, newText: string): DiffLine[]` — clean line-by-line LCS diff for Version Compare modal.
- `openScadRenderer.ts` & `useOpenScad.ts`:
  - Exposes `cancelRender()` (terminating and resetting the active OpenSCAD worker cleanly) and `elapsedMs` timer during active compiles.

### UI & Workshop Capabilities
- **Lithophanes:** Shape picker (`Flat Plate`, `Curved Arc`, `360° Cylinder`) in `LithophaneForm` (curved/cylinder upload binary STL as `cad_<id>.stl` + `'lithophane'` version) + **Backlit** preview mode in `PreviewScene`/`ModelPreview`.
- **Customizer:** Full `number`/`string`/`boolean`/`enum` controls + `Reset defaults` + unlocked on public read-only projects for live preview & direct STL/3MF/OBJ/GLB download.
- **3D Edit:** `Lay Flat`, `Drop to Bed`, `Resize (mm)`, `Drill Hole` (`M3`/`M4`/`M5`/custom click-on-mesh), and `Text Stamp` (`Emboss`/`Deboss`).
- **Inspection & Export:** Real-time Z `Cross-Section` clipping-plane slider, quick camera views (`Top`/`Front`/`Side`/`Iso`), `.3MF` export, `Watertight` / `Open edges` badge, and live `Compiling… Xs [Cancel]` banner.
- **Workshop UX:** `VersionDiffModal` (`Compare`) + `from vN` branch badge in `VersionTimeline`, Light/Dark theme toggle in `Navbar` (`[data-theme="dark"]` in `global.css`), keyboard shortcuts (`F`, `W`, `M`, `Ctrl+S`, `Esc`), and workspace-wide drag-and-drop file upload.
