# 3DPrintSmith — System Architecture (`ARCHITECTURE.md`)

> Living system map maintained by the Coordinator. Workers read this file before coding and treat it as **read-only**, reporting any boundary or contract changes back to the Coordinator.

---

## 1. System Overview

3DPrintSmith is a full-stack web application that converts photos, CAD/mesh files, sketches, and plain-English prompts into 3D-printable STL/3MF/OBJ/GLB files using OpenSCAD.

```mermaid
flowchart LR
  subgraph Client["React SPA (Vite, TypeScript)"]
    Pages["pages/ (thin screens)"]
    Components["components/ (reusable UI)"]
    Hooks["contexts/ & hooks/ (ViewModels)"]
    Api["api/ (HTTP clients)"]
    Lib["lib/ (OpenSCAD, CAD, Canvas, Lithophane, Export)"]
    Workers["workers/ (openscadWorker, occtImportWorker)"]
  end

  subgraph Server["Express JSON API (TypeScript)"]
    MW["middleware/ (CSRF, RateLimit, Auth, Upload)"]
    Routes["routes/ (URL + middleware)"]
    Controllers["controllers/ (HTTP adapter)"]
    Models["models/ (Postgres queries + Quotas)"]
    Services["services/ (Crypto, AI, SCAD, SSRF, Validation)"]
    Err["middleware/errorHandler.ts"]
  end

  DB[("PostgreSQL")]
  LLM["OpenAI-compatible LLM / 3D Mesh AI"]

  Pages --> Components --> Hooks
  Hooks --> Api --> MW --> Routes --> Controllers
  Hooks --> Lib --> Workers
  Controllers --> Models --> DB
  Controllers --> Services
  Services --> LLM
  Controllers -. throws AppError .-> Err
```

**Core Constraints:**
- React SPA (Vite + React Router) consuming an Express JSON API backed by PostgreSQL (in `NODE_ENV=production`, `server/index.ts` also serves `dist/` with a WASM-aware CSP `'wasm-unsafe-eval'`). No Docker; Postgres is the only external system dependency.
- All LLM and organic 3D mesh requests originate from the server (with SSRF DNS-pinning via `urlSafety.ts`) so user API keys never reach the browser.
- All 3D OpenSCAD compilation (`@lofcz/openscad-wasm`) and B-Rep CAD tessellation (`occt-import-js`) happen client-side inside Web Workers so the UI never freezes and no native CAD binary is needed.

---

## 2. Directory & Layer Responsibilities

### Backend — Layered API MVC (`server/`)

Dependencies flow strictly downward: `routes/ → controllers/ → models/ & services/ → db.ts / errors.ts`.

| Path | Role | Allowed / Forbidden |
|---|---|---|
| `server/index.ts` | Bootstraps HTTP server, validates env config (`DATABASE_URL`, `SESSION_SECRET` ≥ 32 chars in prod, `ENCRYPTION_KEY`, `PORT`, `AI_TIMEOUT_MS`, `TRUST_PROXY`, `NODE_ENV`), serves `dist/` in production, handles `SIGTERM`/`SIGINT` graceful shutdown. | Calls `createManagedApp` from `app.ts`. |
| `server/app.ts` | Exports `createManagedApp` and `createApp`: security headers, `/api` `Cache-Control: no-store` & production CSP, `csrfGuard`, JSON parser, `connect-pg-simple` session store, sliding-window `RateLimiter` instances, routes, optional `dist/` static SPA fallback, and `errorHandler`. | Accepts optional test dependencies (`aiFetch`, `meshAiFetch`, `meshAiTimeoutMs`, `meshAiPollIntervalMs`, `dnsLookup`, `disableRateLimit`, `quotas`, etc.) so `supertest` runs without binding a port. |
| `server/db.ts` | `createPool` wrapping `pg.Pool` with `max: 20`, `connectionTimeoutMillis: 5000`, `idleTimeoutMillis: 30000`, `statement_timeout: 30000`, and `pool.on('error')`. | Thin wrapper; no domain queries here. |
| `server/errors.ts` | `AppError` base class + subclasses (`BadRequestError` 400, `UnauthorizedError` 401, `ForbiddenError` 403, `NotFoundError` 404, `ConflictError` 409, `PayloadTooLargeError` 413, `TooManyRequestsError` 429, `UpstreamError` 502, `AiGenerationError` 502, `GatewayTimeoutError` 504). | Zero Express/DB dependencies. |
| `server/sessionHelpers.ts` | `SESSION_COOKIE_NAME`, `getSessionCookieOptions()` (`httpOnly`, `sameSite: 'lax'`, `secure` in prod), `destroySession`. | Session cookie & teardown helpers only. |
| `server/migrate.ts` | Ensures target DB exists, applies pending `server/migrations/*.sql` in lexical order, tracks applied files in `schema_migrations`. | Standalone CLI entry for `npm run migrate`. |
| `server/seed.ts` | Seeds `demo` user (using `DEMO_USER_PASSWORD` or random secret in production) with 3 public projects (*Mountain Sunset Lithophane*, *Adjustable Phone Stand*, *Snap-Fit Storage Box*). | Uses existing models/generators; no AI key required. |
| `server/middleware/` | `requireAuth.ts` (session check → 401), `csrfGuard.ts` (`csrfGuard` Fetch Metadata `Sec-Fetch-Site` + `Origin`/`APP_ORIGIN` + simple-form check + `aiModelsCsrfGuard`), `rateLimit.ts` (`RateLimiter` sliding-window IP/account/user limits), `upload.ts` (`multer` memory storage: 10 MB images, 2 MB thumbnails, 25 MB CAD), `errorHandler.ts` (maps `AppError` + `MulterError` + body-parser errors to `{ error }`). | No domain logic or direct SQL. |
| `server/routes/` | Express routers (`authRoutes.ts`, `projectRoutes.ts`, `imageRoutes.ts`, `cadAssetRoutes.ts`, `aiRoutes.ts`, `exploreRoutes.ts`, `settingsRoutes.ts`, `meshAiRoutes.ts`, `thumbnailRoutes.ts`). | Only maps HTTP verbs/paths + middleware to controller methods. |
| `server/controllers/` | Thin HTTP adapters (`authController.ts`, `projectController.ts`, `versionController.ts`, `imageController.ts`, `cadAssetController.ts`, `aiController.ts`, `exploreController.ts`, `settingsController.ts`, `meshAiController.ts`) + `requestHelpers.ts` (`setBinaryAssetCacheHeaders`, `parsePositiveIntId`, UTF-8 multipart filename decoding). | Reads req params/body/session, calls models/services, sends JSON (or raw bytes on the 4 binary GET endpoints). **Never runs raw SQL.** |
| `server/models/` | Deep Postgres persistence classes (`UserModel`, `ProjectModel`, `VersionModel`, `ImageModel`, `CadAssetModel`, `AiSettingsModel`, `MeshAiSettingsModel`, `AiRequestModel`) + `aiSettingsValidation.ts` + `storageQuotas.ts` (per-user/project count & 250 MB `bytea` quotas including `cad_assets.thumbnail`) + `textValidation.ts` (control-char & lone-surrogate guards). | Owns parameterized SQL, row interfaces, ownership/visibility filters, `version_number`, `geometry`/CAD link derivation, asset deletion guards, and SQL-side `remix()` cloning. |
| `server/services/` | `CryptoService`, `ScadParser`, `imageHeader.ts`, `cadValidation.ts`, `urlSafety.ts` (IPv4/IPv6 CIDR validation + DNS lookup preferring IPv4 `127.0.0.1` for `localhost` + `createPinnedSafeFetch`), `AiService` facade (`aiService.ts` + `aiSecretRedaction.ts`, `aiPromptBuilder.ts`, `aiResponseParser.ts`, `aiModelsParser.ts`), and `MeshAiService` (`meshAiService.ts` + `meshAiProviders.ts`, `meshAiHttp.ts`). | Hides AES-256-GCM encryption, SSRF-pinned LLM and 3D mesh HTTP calls, model capability parsing, prompt assembly (including Rule #11 `hull()`/`minkowski()` guard), 1,000-char redacted error caps, image/CAD/GLB validation, and SCAD ref parsing. |
| `server/migrations/` | 9 numbered SQL files (`001_init.sql` through `009_ai_request_kind.sql`). | Source of truth for schema (`session`, circular FK `ALTER TABLE`, `cad_assets` + `thumbnail`, deferred FKs, token usage columns, index cleanup, `user_mesh_ai_settings`, `ai_requests.request_kind`). |
| `server/tests/` & `server/e2e/` | 33 public-boundary `*.test.ts` suites (375 passing tests across 95 suites via `npm test`) + `server/e2e/smoke.ts` (12-journey Playwright Chromium E2E suite via `npm run test:e2e`). | Tests routes and deep modules through public interfaces only; never mocks internal models/SQL. |

### Frontend — Layered MVVM-Style (`client/src/`)

Dependencies flow strictly one way: `api/ & lib/ → contexts/ & hooks/ → components/ → pages/`.

| Path | Role | Allowed / Forbidden |
|---|---|---|
| `client/src/api/` | Typed HTTP clients (`httpClient.ts` with `requestJson`, `fetchBytes`, `fetchStaticBytes`; `authApi.ts`, `projectsApi.ts`, `versionsApi.ts`, `imagesApi.ts`, `cadAssetsApi.ts`, `aiApi.ts`, `exploreApi.ts`, `aiSettingsApi.ts`, `meshAiApi.ts`). | **The only place `fetch()` lives.** Throws `ApiError`, exports shared API response interfaces. **Zero React imports.** |
| `client/src/lib/` | Deep React-free browser domain modules: `openScadRenderer.ts`, `scadLibraries.ts`, `scadImageRefs.ts`, `scadCadRefs.ts`, `scadParams.ts`, `scadTransforms.ts`, `cadConverter.ts` facade (`cadStlBinary.ts`, `cadOcctClient.ts`, `cadMeshLoader.ts`, `cadTextValidation.ts`), `cadThumbnail.ts`, `imageCanvasSession.ts`, `imageUtils.ts`, `lithophaneGenerator.ts`, `curvedLithophane.ts`, `meshExporter.ts`, `meshIslands.ts`, `printabilityCheck.ts`, `stlPrintStats.ts`, `stlDownload.ts`, `laserUtils.ts`, `lineDiff.ts`, `projectPageUtils.ts`, `starterTemplates.ts`. | Owns worker orchestration, CAD/STL conversion, offscreen STL thumbnail rendering, canvas tools, lithophanes, printability checks, multi-format export, and SCAD transforms. **Zero React imports.** |
| `client/src/workers/` & `client/public/libraries/` | `openscadWorker.ts` (`@lofcz/openscad-wasm`, lazy `/fonts`, `/mcad`, and `client/public/libraries/bosl2.zip` with 56 BOSL2 `.scad` modules + BSD-2-Clause `LICENSE`) and `occtImportWorker.ts` (lazy `occt-import-js`, terminated on settle). | Pure Web Worker scripts and static offline library archive. |
| `client/src/contexts/` | `AuthContext.tsx` (current user session state + `useAuth`). | Thin React context over `authApi`. |
| `client/src/hooks/` | ViewModel hooks (`useProjects`, `useProject`, `useImages`, `useCadAssets`, `useExplore`, `useAiSettings`, `useMeshAiSettings`, `useOpenScad`, `useLaserOverlay`, `useViewportBridge`, `useViewportShortcuts`, `useModalFocusTrap`, `useTheme`). | Owns async state, resets on `projectId` change, exposes named action helpers using functional `setState`. |
| `client/src/components/` | Self-contained UI & tools (`QuickStartBar`, `NewProjectForm`, `ProjectCard`, `ExploreCard`, `ProjectHeader`, `PublishToggle`, `RemixButton`, `AssetsPanel`, `ImagePanel`, `ImageEditor`, `LithophaneForm`, `CadPanel`, `CadStagedCard`, `CadAssetList`, `CadAssetThumb`, `ModelPreview`, `ModelPreviewToolbar`, `PreviewScene`, `Edit3dToolbar`, `Edit3dSubtoolBar`, `LaserControls`, `MeasureControls`, `PromptPanel`, `OrganicMeshPanel`, `CodePanel`, `CustomizeBar`, `VersionTimeline`, `VersionDiffModal`, `AiSettingsForm`, `MeshAiSettingsForm`, `AiUsageCard`, `Navbar`, `ErrorBanner`, `ProjectLoadingState`, `ProjectNotFound`). | Owns local form state, `submitting`/`deleting` guards, inline errors, WCAG 2.1 AA focus trapping. |
| `client/src/pages/` | Route views (`LoginPage`, `SignupPage`, `DashboardPage`, `ProjectPage`, `ExplorePage`, `SettingsPage`). | Short (~50–100 lines; `ProjectPage.tsx` is 98 lines); composes hooks and components. |
| `client/src/styles/` | `global.css` (Light + `[data-theme="dark"]` CSS custom properties, reset, typography) + per-component/page `.css` files. | Plain CSS only (no `backdrop-filter` over WebGL canvas). |

---

## 3. Deep Module Contracts

Each deep module exposes a narrow, single-return-type public API and hides its internal complexity. Methods throw `AppError` subclasses on invalid/missing/unauthorized states instead of returning error unions.

### Backend Deep Modules
- **`UserModel` (`server/models/userModel.ts`)**
  - Hides bcrypt hashing (cost 12), username normalization/validation (trimmed, 3–30 chars, no control or zero-width characters; case-sensitive), password validation (≥ 8 chars, ≤ 72 UTF-8 bytes so bcrypt never silently truncates), and duplicate-username conflict detection (pre-check plus Postgres `23505` → `ConflictError` for concurrent signups).
  - Public methods: `createUser(username, password): Promise<User>`, `authenticate(username, password): Promise<User>`, `findById(userId): Promise<User | null>`.
- **`ProjectModel` (`server/models/projectModel.ts`)**
  - Hides ownership/visibility SQL filtering (non-owners receive `NotFoundError` for private projects), starter version 1 creation (`source: 'blank'`, optional custom `scadCode`), publish timestamps, Explore search/pagination, storage quota assertions, and SQL-side `remix()` cloning of images, CAD assets, and thumbnails.
  - Public methods: `listOwned(userId): Promise<ProjectSummary[]>`, `create(userId, title, starterScadCode): Promise<ProjectDetail>`, `getOwned(projectId, userId): Promise<ProjectDetail>`, `getViewable(projectId, viewerUserId): Promise<ProjectDetail>`, `update(projectId, userId, patch): Promise<ProjectDetail>`, `delete(projectId, userId): Promise<void>`, `listPublicExplore(search, page): Promise<ExploreResponse>`, `remix(sourceProjectId, versionId, userId): Promise<ProjectDetail>`.
- **`VersionModel` (`server/models/versionModel.ts`)**
  - Hides immutable append-only versioning (`version_number = max + 1`), automatic `geometry` and `cad_assets` link derivation via `ScadParser`, verifying all referenced `image_id`s and `cad_asset_id`s belong to the same project, ancestor prompt walking (`getAncestorPrompts`), restore copying, and thumbnail storage.
- **`ImageModel` (`server/models/imageModel.ts`) & `CadAssetModel` (`server/models/cadAssetModel.ts`)**
  - Hide `bytea` storage, per-project & 250 MB user quota checks (`storageQuotas.ts`), image derivation lineage (`derived_from_image_id`), project-scoped access checks, binary lookup, CAD thumbnail storage/fallback (`getThumbnailById`, `setThumbnail`), and reference-checked deletion (`delete`, throwing `ConflictError` `409` if referenced by `version_images` or `version_cad_assets`).
- **`CryptoService` (`server/services/cryptoService.ts`)**
  - Hides AES-256-GCM key derivation/validation (`ENCRYPTION_KEY`), random IV generation, auth tag handling, and base64 encoding.
- **`ScadParser` (`server/services/scadParser.ts`)**
  - Hides comment-aware regex parsing and ID rewriting for both `img_<imageId>.png` and `cad_<cadAssetId>.(stl|svg|dxf|off)` references.
- **`AiService` (`server/services/aiService.ts` facade)**
  - Backed by `aiSecretRedaction.ts`, `aiPromptBuilder.ts`, `aiResponseParser.ts`, and `aiModelsParser.ts`, plus SSRF DNS-pinning via `urlSafety.ts` (`createPinnedSafeFetch`).
  - Public methods: `generateScad(request): Promise<AiGenerateResult>`, `testConnection(config): Promise<AiTestResult>`, `listModels(config): Promise<AiModelOption[]>`.

### Frontend Deep Modules
- **`HttpClient` (`client/src/api/httpClient.ts`)**
  - Wraps `fetch()` with `credentials: 'include'`, `X-Requested-With: 3DPrintSmith`, JSON serialization, `fetchBytes`, `fetchStaticBytes` (same-origin static assets such as `/libraries/bosl2.zip`), and uniform `ApiError(status, message)` throwing.
- **`OpenScadRenderer` (`client/src/lib/openScadRenderer.ts`)**
  - Owns Web Worker lifecycle (lazy spawn, idle termination after 30s, periodic worker recycling every 15 compiles, `cancelRender()`), asset prefetching (`img_<id>.png` and `cad_<id>.<ext>`), and returning compiled STL `ArrayBuffer` + stderr diagnostics.
- **`cadConverter` (`client/src/lib/cadConverter.ts` facade)**
  - Backed by `cadStlBinary.ts`, `cadOcctClient.ts`, `cadMeshLoader.ts`, and `cadTextValidation.ts` + lazy `occtImportWorker.ts` (terminated on settle). Supports 16 formats (`.step`/`.stp`/`.iges`/`.igs`/`.brep`, `.stl`/`.obj`/`.ply`/`.3mf`/`.glb`/`.gltf`/`.amf`/`.dae`, `.off`/`.svg`/`.dxf`/`.scad`).
- **`ImageCanvasSession` (`client/src/lib/imageCanvasSession.ts`)**
  - Owns non-destructive offscreen canvas editing (eraser brush, BFS magic-wand `Bg Remove`, `Draw` brush, undo stack, crop, brightness/contrast, invert, grayscale, flattening transparency to white) and PNG blob export.
- **`LithophaneGenerator` (`client/src/lib/lithophaneGenerator.ts`) & `curvedLithophane.ts`**
  - Generate flat OpenSCAD `surface()` plates (`lithophaneGenerator.ts`) or watertight curved arc (`60°–240°`) / 360° cylinder binary STLs (`curvedLithophane.ts`).

---

## 4. Data Model & Key Invariants

Full column definitions live in [SPEC.md §4](file:///home/admin/Github/final/SPEC.md#L119-L208). Critical architectural invariants:

1. **Circular FK order:** `projects.remixed_from_version_id` → `versions(version_id)` is added via `ALTER TABLE` after both `projects` and `versions` exist in `001_init.sql`.
2. **Immutable versions:** Versions are never edited in place. Restoring a past version creates a *new* version with `source = 'restore'` and `parent_version_id = restoredVersionId`.
3. **Code is the single source of truth for geometry images:** Every version save extracts `img_<id>.png` references from `scad_code` via `ScadParser` and inserts `(version_id, image_id, 'geometry')` rows in `version_images`. All referenced images must belong to the same project.
4. **Dual-role images & safe cascade delete:** `version_images` has `PRIMARY KEY (version_id, image_id, role)` so one image can be both `reference` and `geometry` on a version. Both `version_images.image_id` and `version_cad_assets.cad_asset_id` use `DEFERRABLE INITIALLY DEFERRED` foreign keys (`004_defer_asset_fks.sql`) so deleting a project cascades cleanly regardless of PostgreSQL RI trigger OID order while standalone deletion of a referenced asset remains blocked.
5. **Private visibility secrecy:** Unauthorized viewers requesting a private project, its versions, its images, or its CAD assets always receive `404 Not Found`.
6. **JSON-only API except four binary GET routes:** Only `GET /api/images/:imageId`, `GET /api/versions/:versionId/thumbnail`, `GET /api/cad-assets/:cadAssetId` (`application/octet-stream` + `attachment` + `nosniff`), and `GET /api/cad-assets/:cadAssetId/thumbnail` (`image/png` + `nosniff`) return raw binary bytes. Every other endpoint (including uploads and all error responses `{ "error": "..." }`) returns JSON.
7. **Session storage:** `connect-pg-simple` uses the `session` table created in `001_init.sql` (`createTableIfMissing: false`).
8. **Migrations (`001`–`009`):** `001_init.sql` (base tables + `session` + circular FK), `002_indexes.sql` (lookup/Explore indexes), `003_cad_assets.sql` (`cad_assets`, `version_cad_assets`, `cad_import` source), `004_defer_asset_fks.sql` (deferred asset FKs), `005_ai_usage_tokens.sql` (`prompt_tokens`, `completion_tokens`, `idx_ai_requests_user_created`), `006_drop_duplicate_indexes.sql` (removes 3 duplicate B-tree indexes from `001_init.sql` covered by `002_indexes.sql`), `007_mesh_ai_settings.sql` (`user_mesh_ai_settings` with per-user `provider`, `base_url`, and AES-256-GCM encrypted key), `008_cad_asset_thumbnails.sql` (`cad_assets.thumbnail bytea`), `009_ai_request_kind.sql` (`ai_requests.request_kind` `'llm' | 'mesh'` + `idx_ai_requests_user_kind_created`).

---

## 5. Key Data Flows

### Version Render & Thumbnail Capture (Browser)
1. Editor loads active `VersionDetail` (`scadCode`) via `useProject(projectId)`.
2. `useOpenScad` passes `scadCode` to `OpenScadRenderer`.
3. `OpenScadRenderer` parses `img_<id>.png` and `cad_<id>.(stl|svg|dxf|off)` filenames, fetches each via `/api/images/:id` or `/api/cad-assets/:id`, mounts them (plus lazy offline `MCAD`, `BOSL2`, and `fonts` bundles when needed) into `@lofcz/openscad-wasm`'s virtual FS inside `openscadWorker.ts`, and compiles with `--backend=manifold --export-format=binstl`.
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
  source: 'lithophane' | 'ai' | 'manual' | 'restore' | 'remix' | 'image_edit' | 'blank' | 'cad_import';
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
| `POST /api/projects` | logged in | `{ title, scadCode? }` (`title` trimmed, 1–100 chars; optional `scadCode` ≤ 100 KB, no NUL/surrogates) | `201 { project: ProjectDetail }` with version 1 (`source: 'blank'`, starter code or validated `scadCode`) |
| `GET /api/projects/:projectId` | owner, or anyone if public | — | `200 { project }`; private + non-owner → `404` |
| `PATCH /api/projects/:projectId` | owner | any of `{ title, description, visibility }` | `200 { project }`; setting `public` sets `published_at` if null |
| `DELETE /api/projects/:projectId` | owner | — | `200 { ok: true }` |
| `GET /api/projects/:projectId/versions` | viewer | — | `200 { versions }` |
| `GET /api/projects/:projectId/versions/:versionId` | viewer | — | `200 { version: VersionDetail }`; version not in project → `404` |
| `POST /api/projects/:projectId/versions` | owner | `{ scadCode, source, prompt }` — `source` ∈ `manual`, `lithophane`, `image_edit`, `cad_import`; `prompt` string or `null` | `201 { version: VersionDetail }` (`parent_version_id` = previous latest; geometry & CAD links derived from code) |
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
| `DELETE /api/images/:imageId` | owner (`requireAuth` + `projectModel.getOwned`) | — | `200 { ok: true }` (`409 Conflict` if referenced in `version_images`; private/foreign/missing → uniform `404`) |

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
  hasThumbnail: boolean;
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
| `GET /api/cad-assets/:cadAssetId/thumbnail` | viewer of its project (private non-owner or missing/null thumbnail → uniform `404 { error: 'Thumbnail not found' }`) | — | `200` raw PNG bytes (`Content-Type: image/png`, `X-Content-Type-Options: nosniff`, `setBinaryAssetCacheHeaders(..., 60)`); falls back to earliest referencing `versions.thumbnail_png` when `cad_assets.thumbnail IS NULL` |
| `PUT /api/cad-assets/:cadAssetId/thumbnail` | owner (`requireAuth` + pre-multer `verifyCadThumbnailTarget`) | `multipart/form-data` field `file` (`cadThumbnailUpload` ≤ 2 MB, PNG ≤ 2048×2048 via `inspectImageBuffer`, quota-checked delta) | `200 { ok: true }` (JSON) |
| `DELETE /api/cad-assets/:cadAssetId` | owner (`requireAuth` + `projectModel.getOwned`) | — | `200 { ok: true }` (`409 Conflict` if referenced in `version_cad_assets`; private/foreign/missing → uniform `404`) |

**Integrity, Security, Remix & AI Contracts:**
- **Binary asset exception update:** `GET /api/cad-assets/:cadAssetId` (`application/octet-stream` + `attachment` + `nosniff`) and `GET /api/cad-assets/:cadAssetId/thumbnail` (`image/png` + `nosniff`) join `GET /api/images/:imageId` and `GET /api/versions/:versionId/thumbnail` as the four raw-byte GET endpoints.
- **SVG security (`server/services/cadValidation.ts`):** Reject `<script`, `javascript:`, `<foreignObject`, and inline `on[a-z]+\s*=` handlers; validate UTF-8 + `<svg` root element.
- **STL server-side validation:** Verify `byteLength >= 84`, `1 <= triangleCount <= 500000`, `84 + triangleCount * 50 === byteLength`, finite float32 vertices, recompute `bboxMin/Max/size` server-side.
- **Version derivation (`ScadParser` + `VersionModel`):** `ScadParser.extractGeometryCadAssets(scadCode)` extracts comment-masked, path-anchored `cad_([1-9]\d*)\.(stl|svg|dxf|off)` refs; `VersionModel` verifies each referenced `cadAssetId` belongs to `projectId` AND matches `stored_format`, inserts `version_cad_assets` links, and returns `cadAssets: VersionCadAssetLink[]` on `VersionDetail`. `POST /api/projects/:projectId/versions` accepts `source: 'cad_import'`.
- **Remix (`ProjectModel.remix`):** Copies all `cad_assets` (including `thumbnail`) linked via `version_cad_assets` to the new private project (enforcing `storageQuotas.ts` across `data` + `thumbnail` bytes), rewrites `cad_<oldId>.<ext>` → `cad_<newId>.<ext>` via `ScadParser.rewriteCadAssetIds`, and links them on remix version 1.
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
  averageLatencyMs: number | null;
  recent: AiUsageEntry[];
}
```

| Method & Path | Auth | Response |
|---|---|---|
| `GET /api/settings/ai/models` | `requireAuth` | `200 { models: AiModelOption[] }` — calls `GET {savedBaseUrl}/models` server-side with the saved decrypted key (SSRF-checked, `redirect: 'error'`, 2 MB cap, secret-redacted). Strips leading `models/` prefix on `generativelanguage.googleapis.com`; sets `supportsVision` from provider capability metadata (e.g. Venice `model_spec.capabilities.supportsVision`) or known Gemini multimodal families (`null` when unknown). Returns `400` if AI settings are unconfigured. |
| `GET /api/settings/ai/usage?kind=llm\|mesh` | `requireAuth` | `200 { usage: AiUsageSummary }` — aggregate request, token, and `averageLatencyMs` stats + latest 10 `ai_requests` rows for the signed-in user filtered by `request_kind` (`'llm'` default or `'mesh'`; no raw responses or error bodies). |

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

## 14. API & Client Contracts — Overhangs, 3D Ruler, Quick Start & Multi-Format Export (Milestone 9)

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
- `DashboardPage` + `QuickStartBar` + `AssetsPanel`:
  - `DashboardPage` renders `NewProjectForm` and a compact `QuickStartBar` (`Import CAD / STL` opening `/projects/<id>?tab=cad`, `Photo Lithophane`, and `Browse Explore` — **no** Dashboard template cards). `starterTemplates.ts` remains tested in `client/src/lib/`; sample public projects are seeded into Explore via `npm run seed`. `AssetsPanel` honors `?tab=cad` on initial load.

---

## 15. Client Contracts — 3D Creation & Inspection Studio (Milestone 10)

Zero new database migrations or npm dependencies; builds strictly on existing PostgreSQL tables (`projects`, `versions`, `images`, `cad_assets`), bundled Three.js + `fflate`, and `@lofcz/openscad-wasm`.

### Pure Domain Libraries (`client/src/lib/` — ZERO React imports)
- `curvedLithophane.ts`:
  - `LithophaneShape = 'flat' | 'arc' | 'cylinder'`.
  - `generateCurvedLithophaneStl(luminanceGrid: Uint8Array, gridWidth: number, gridHeight: number, options: CurvedLithophaneOptions): ArrayBuffer` — generates watertight canonical binary STL (`84 + triCount * 50`, `<= 500000` tris, finite float32, `minZ === 0`) for freestanding `'arc'` (`60°–240°`, default `120°`) and `'cylinder'` (`360°` hollow lamp) lithophanes with optional top/bottom rims.
- `meshExporter.ts`:
  - Expands `ExportFormat` to `'stl' | 'obj' | 'glb' | '3mf'`.
  - STL, 3MF, and OBJ export Z-up grounded millimeter geometry (`convertGeometryTo3mf(geometry)` builds a `.3mf` ZIP with `[Content_Types].xml`, `_rels/.rels`, `3D/3dmodel.model` `unit="millimeter"` using `fflate`), while `convertGeometryToGlb(geometry)` rotates to glTF 2.0 mandatory Y-up.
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

---

## 16. Milestone 11 & Production Hardening Contracts

### Offline OpenSCAD Libraries & Fonts (`client/src/lib/scadLibraries.ts`, `client/src/workers/openscadWorker.ts`)
- `detectRequiredScadLibraries(scadCode)` scans comment/string-masked code for `include`/`use <MCAD/...>` or `<BOSL2/...>` directives.
- `openscadWorker.ts` lazily imports `@lofcz/openscad-wasm/mcad`, lazy-fetches `/libraries/bosl2.zip` (`client/public/libraries/bosl2.zip`: 56 BOSL2 `.scad` modules + BSD-2-Clause `LICENSE`, unpacked and path-traversal checked by `unpackBosl2Archive`), and lazily mounts `@lofcz/openscad-wasm/fonts` whenever `BOSL2` or `text(` (including `Text Stamp`) is detected.
- `scadTransforms.ts` (`__ps_edit_<N>()`) hoists top-level `include`/`use` directives and Customizer parameters to file scope so repeated 3D edits work seamlessly with `BOSL2`/`MCAD` and Customizer sliders.

### Inline Printability `Fix with AI` (`useViewportBridge.ts`, `ModelPreview.tsx`, `ModelPreviewToolbar.tsx`)
- `AiFixRequest` (`'compileError' | 'openEdges' | 'floatingParts'`) extends 1-click **`Fix with AI`** from OpenSCAD compile errors to `Open edges (N)` and `Floating part(s)` warnings in `ModelPreviewToolbar` for project owners, generating targeted Manifold/connectivity repair prompts. `ModelPreviewToolbar` suppresses **`Fix with AI`** on `Open edges` when the active code imports `.stl`/`.off` meshes (with an explanatory tooltip), and `useViewportBridge` attaches `captureViewportSnapshot(false)` and extracted `cadAssetIds` on printability fixes.

### Production Security, Quotas & Accessibility
- **Migrations `006_drop_duplicate_indexes.sql`:** Drops redundant indexes from `001_init.sql` superseded by `002_indexes.sql`.
- **SSRF & Rate Limiting:** `urlSafety.ts` blocks private/loopback/link-local/metadata IPv4/IPv6 CIDRs, performs DNS validation, and pins resolved IPs in `createPinnedSafeFetch` (controlled in dev/prod by `ALLOW_LOCAL_AI_URLS`). `rateLimit.ts` protects `/api/auth/signup`, `/api/auth/login`, write/upload/remix endpoints, and AI endpoints.
- **CSRF & Hosting:** `csrfGuard` (`Sec-Fetch-Site` + `Origin`/`APP_ORIGIN` + simple-form header check) guards state-changing `/api` routes; `aiModelsCsrfGuard` protects `GET /api/settings/ai/models`. In `NODE_ENV=production`, `server/index.ts` enforces a ≥ 32-char non-placeholder `SESSION_SECRET`, sets `TRUST_PROXY`, serves `dist/` with `'wasm-unsafe-eval'` SPA CSP, returns `Cache-Control: no-store` on `/api/*` and private binary assets, and shuts down gracefully on `SIGTERM`/`SIGINT`.
- **Accessibility:** WCAG 2.1 AA contrast across Light & Dark themes, `useModalFocusTrap` across modals (`ImageEditor`, `LithophaneForm`, `VersionDiffModal`), and full keyboard/ARIA support.

---

## 17. API & Client Contracts — Organic 3D Mesh Generation & Model Browser Fix (Milestone 12)

### Database Migration (`server/migrations/007_mesh_ai_settings.sql`)
- `user_mesh_ai_settings`: `user_id integer PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE`, `provider text NOT NULL CHECK (provider IN ('meshy', 'tripo', 'self_hosted'))`, `base_url text NOT NULL`, `encrypted_api_key text`, `api_key_last4 text`, `updated_at timestamptz NOT NULL DEFAULT now()`.

### Mesh AI Settings & Generation REST API (`server/routes/meshAiRoutes.ts`, `server/controllers/meshAiController.ts`)

```ts
type MeshAiProvider = 'meshy' | 'tripo' | 'self_hosted';

interface MeshAiSettingsSummary {   // GET /api/settings/mesh-ai → { settings: MeshAiSettingsSummary | null }
  provider: MeshAiProvider;
  baseUrl: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

type GenerateMeshResult =           // POST /api/projects/:projectId/mesh-ai
  | { kind: 'version'; version: VersionDetail; cadAsset: CadAssetMeta }   // 201 (self_hosted STL)
  | { kind: 'glb'; filename: string; glbBase64: string; promptLabel: string; provider: 'meshy' | 'tripo' }; // 200 (remote GLB)
```

| Method & Path | Auth / Middleware | Request | Response |
|---|---|---|---|
| `GET /api/settings/mesh-ai` | `requireAuth` | — | `200 { settings: MeshAiSettingsSummary \| null }` |
| `PUT /api/settings/mesh-ai` | `requireAuth` | `{ provider, baseUrl, apiKey }` (`provider` ∈ `'meshy' \| 'tripo' \| 'self_hosted'`; shared `aiSettingsValidation.ts` validates/canonicalizes `baseUrl` and `apiKey`; blank `apiKey` keeps stored key only if `provider` and `baseUrl` origin match) | `200 { settings: MeshAiSettingsSummary }` |
| `DELETE /api/settings/mesh-ai/key` | `requireAuth` | — | `200 { settings: MeshAiSettingsSummary \| null }` |
| `POST /api/settings/mesh-ai/test` | `requireAuth` + `aiRateLimit` | — | `200 { ok: boolean, message: string }` (`self_hosted`: `GET /health`; `meshy`: `GET /openapi/v2/text-to-3d?page_size=1`; `tripo`: `GET /v2/openapi/user/balance`) |
| `POST /api/projects/:projectId/mesh-ai` | `requireAuth` + `aiRateLimit` + `projectModel.getOwned` | `{ prompt?, referenceImageId? }` (`prompt` trimmed ≤ 1000 chars, no forbidden chars; `referenceImageId` project-owned image ≤ 2 MB; at least one required) | `201 { kind: 'version', version, cadAsset }` for `self_hosted`, or `200 { kind: 'glb', ... }` for `meshy`/`tripo` (`429` if > 2 concurrent mesh jobs per user) |

### Backend Persistence, Services & Security Invariants
- **`MeshAiSettingsModel` (`server/models/meshAiSettingsModel.ts`) & `aiSettingsValidation.ts`:**
  - `aiSettingsValidation.ts` centralizes `validateBaseUrl` (trimmed, no forbidden chars, strips trailing `/`, `1..500` chars, SSRF-checked via `validateAndCanonicalizeAiBaseUrl`) and `validateApiKey` (`8..512` printable ASCII `0x21..0x7e` chars when non-empty) across both `AiSettingsModel` and `MeshAiSettingsModel`.
  - `MeshAiSettingsModel` encrypts `encrypted_api_key` as JSON `{ ciphertext, iv, tag }` via `CryptoService` (AES-256-GCM) and prevents silent credential redirection by requiring a new (or removed) key whenever `provider` or `new URL(baseUrl).origin` changes.
- **`MeshAiService` (`server/services/meshAiService.ts`) + `meshAiProviders.ts` + `meshAiHttp.ts`:**
  - Configured in `server/app.ts` with `DEFAULT_MESH_AI_TIMEOUT_MS = 300000` (5 min) and `DEFAULT_MESH_AI_POLL_INTERVAL_MS = 2000` (2 s).
  - `MeshAiHttpClient` (`meshAiHttp.ts`) enforces DNS-pinned SSRF validation (`createPinnedSafeFetch` + `resolveAndValidateHost`), `redirect: 'error'`, bounded response reads (2 MB JSON, 256 KB error bodies, 25 MB self-hosted STL, 15 MB remote GLB), and secret redaction (`redactSecret`).
  - **Remote-to-loopback pivot protection:** `generateRemoteGlb` checks `allowLoopbackDownload = isAllowedLoopbackHost(parsedBaseUrl.hostname)`, and `MeshAiHttpClient.validateEndpoint` sets `allowLocal = isLocalAiUrlAllowed() && allowLoopbackDownload` for model download URLs (`isDownloadUrl: true`), blocking remote providers from pivoting download fetches onto `localhost`/`127.0.0.1`/`[::1]` even when `ALLOW_LOCAL_AI_URLS` is enabled. `assertSafeDownloadUrl` also rejects whitespace, credentials, and fragments.
  - **glTF 2.0 header validation (`validateGlbHeader`):** verifies `byteLength >= 12`, ASCII magic `'glTF'`, version `2`, and header length matching `glbBuffer.byteLength` before returning GLB bytes.
  - **Provider adapters (`meshAiProviders.ts`):** `runMeshyTask` (`POST /openapi/v2/text-to-3d` or `/openapi/v2/image-to-3d` + status polling for `model_urls.glb`) and `runTripoTask` (optional multipart `POST /v2/openapi/upload` + `POST /v2/openapi/task` + status polling for `output.model` / `output.pbr_model`).
- **Compensating `cad_assets` cleanup (`meshAiController.ts`):** For `self_hosted`, the returned binary STL is validated via `validateCadBuffer(stlBuffer, 'stl')`, saved via `CadAssetModel.create`, and wrapped in a new `'ai'` version (`scale_factor` OpenSCAD wrapper); if `versionModel.create` fails, `cadAssetModel.deleteById(cadAsset.cadAssetId)` removes the orphaned asset before rethrowing.

### Frontend Layer Additions (`client/src/`)
- **`client/src/api/meshAiApi.ts`** (zero React imports): typed client (`getMeshAiSettings`, `saveMeshAiSettings`, `deleteMeshAiKey`, `testMeshAiConnection`, `generateOrganicMesh`) and exported contracts (`MeshAiProvider`, `MeshAiSettingsSummary`, `SaveMeshAiSettingsInput`, `TestMeshAiResult`, `GenerateMeshInput`, `GenerateMeshResult`).
- **`client/src/hooks/useMeshAiSettings.ts`:** ViewModel hook owning load, save, key removal, and connection test state with unmount guards and functional `setState`.
- **`client/src/components/MeshAiSettingsForm.tsx`** (rendered on `SettingsPage.tsx`): quick-fill presets (**Meshy API**, **Tripo3D API**, **Self-Hosted (Hunyuan3D)**), provider selector, base URL, encrypted key management, and connection test.
- **`client/src/components/OrganicMeshPanel.tsx`:** Text-to-3D / Image-to-3D panel (`1000`-char prompt, project reference image selector, `AbortController` cancel). Handles `kind === 'version'` directly via `onApplyOrganicVersion`, or decodes `kind === 'glb'` base64, converts to binary STL via `convertCadFile` (`rotateYUpToZUp: true`, `centerOnBuildPlate: true`), uploads to `/api/projects/:projectId/cad-assets`, and creates a `'cad_import'` version with a `scale_factor` Customizer slider.
- **`client/src/components/PromptPanel.tsx`:** ARIA `tablist` with **Parametric CAD** (`OpenSCAD LLM`) and **Organic 3D** (`Diffusion / Mesh`) tabs; both `tabpanel`s stay **kept mounted** (`hidden={mode !== ...}`) so prompts, attachments, and in-flight jobs survive tab switching while resetting on `projectId` change.
- **`client/src/hooks/useProject.ts` & `useViewportBridge.ts`:** Combines `scadGenerating || organicGenerating` into `aiGenerating` (disabling concurrent AI/mesh/manual/version actions across both modes); `handleApplyOrganicVersion` applies the new version, refreshes `cadAssets`, and clears laser marks.
- **`client/src/components/AiSettingsForm.tsx` (`connectionDirty` model browser fix):** Separates `connectionDirty` (`settings === null || baseUrl.trim() !== settings.baseUrl || apiKey.trim().length > 0`) from `isDirty` (which also tracks `model.trim() !== settings.model`), keeping **Load Available Models** enabled while picking or editing a model name before saving.

---

## 18. Post-M12 Studio & Backend Enhancements

### Database Migrations (`008`–`009`)
- `server/migrations/008_cad_asset_thumbnails.sql`: adds `thumbnail bytea` to `cad_assets`; `storageQuotas.ts` (`getUserStorageBytes`) and `ProjectModel.remix` include `cad_assets.thumbnail` bytes in per-user 250 MB storage quota accounting and remix cloning.
- `server/migrations/009_ai_request_kind.sql`: adds `request_kind text NOT NULL DEFAULT 'llm' CHECK (request_kind IN ('llm', 'mesh'))` to `ai_requests` plus composite index `idx_ai_requests_user_kind_created ON ai_requests (user_id, request_kind, created_at DESC, ai_request_id DESC)`.

### Backend Additions & Hardening
- **Asset Deletion (`DELETE /api/images/:imageId`, `DELETE /api/cad-assets/:cadAssetId`):** Owner-only endpoints (`ImageController.destroy` / `ImageModel.delete` and `CadAssetController.destroy` / `CadAssetModel.delete`) returning uniform anti-oracle `404` to non-owners, `409 Conflict` when referenced by any saved version (`version_images` / `version_cad_assets`, via pre-check and `23503` FK handler), and `200 { ok: true }` on success.
- **CAD Asset Thumbnails (`GET` & `PUT /api/cad-assets/:cadAssetId/thumbnail`):** `GET` serves `cad_assets.thumbnail` directly or falls back to the earliest referencing `versions.thumbnail_png` (uniform `404` when inaccessible or absent); `PUT` uses pre-multer `verifyCadThumbnailTarget` + `cadThumbnailUpload` (≤ 2 MB) + `inspectImageBuffer` (PNG, ≤ 2048×2048) + `assertUserStorageQuota` delta validation.
- **Mesh AI Usage Logging & Usage Filter (`GET /api/settings/ai/usage?kind=llm|mesh`):** `SettingsController.getUsage` accepts `kind` (`'llm'` or `'mesh'`), and `AiRequestModel.getUsageSummary` returns `averageLatencyMs: number | null` alongside counts/tokens/recent rows. `MeshAiController` logs every Organic 3D generation attempt (`request_kind = 'mesh'`, provider + mode label, redacted `error_message`, zero raw prompt/response/image persisted).
- **AI Prompting, Error Caps, Filenames & SSRF Polish:**
  - `AiController.generate` auto-merges `project.latestVersion.images` where `role === 'geometry'` (up to `MAX_GEOMETRY_IMAGE_IDS = 10`) alongside active `cadAssets`.
  - `aiPromptBuilder.ts` Rule #11 forbids wrapping imported `.stl`/`.off` meshes or concave 3D models in `hull()` or `minkowski()` shortcuts.
  - `aiResponseParser.ts` and `meshAiProviders.ts` cap extracted, secret-redacted upstream error details at `1,000` characters.
  - `urlSafety.ts` (`resolveAndValidateHost`) prefers IPv4 `127.0.0.1` over IPv6 `::1` when resolving `localhost`.
  - `meshAiController.ts` (`buildMeshFilename`) derives Image-to-3D filenames as `<slug>-3d.stl`/`.glb` from the reference image filename stem when no text prompt is provided.

### Frontend Additions & UX Polish
- **Offscreen CAD Thumbnails & Asset Management:** `client/src/lib/cadThumbnail.ts` (`renderStlThumbnailPng`) renders a 160×120 isometric terracotta studio PNG offscreen via Three.js and immediately calls `dispose()` + `forceContextLoss()` in `finally` (triggered best-effort by `useCadAssets` after `.stl` uploads). `client/src/components/CadAssetThumb.tsx` renders 40×40 thumbnails with cube fallback; `CadAssetList.tsx` and `PromptPanel.tsx` show `In model` badges + thumbnails; `CadAssetList.tsx` and `ImagePanel.tsx` provide owner-only `Delete` actions (with confirmation, double-click guards, and `aiGenerating` lock).
- **`AiUsageCard.tsx`:** Adds an **OpenSCAD LLM** | **Organic 3D** segmented toggle (`useAiSettings` + `aiSettingsApi.getUsage(kind, signal)`) and an **Avg Latency** summary tile.
- **`OrganicMeshPanel.tsx`:** Adds an explicit **Text-to-3D** | **Image-to-3D** mode toggle with harmonized thumbnail attachment cards (`Reference 0/1`).
- **`VersionTimeline.tsx`:** Moves version prompts into a selectable block outside the `<button>` selector with **`Show full prompt`** / **`Show less`** expansion and one-click **`Copy prompt`**.
- **`ImageEditor.tsx`:** Adds a **`Cancel Crop`** button, **`Crop`** mode toggle-off, and **`Escape`** handling that cancels Crop mode before closing the modal.
- **`ModelPreviewToolbar.tsx` & `useViewportBridge.ts`:** Removes the toolbar mesh volume/PLA/tris stats pill, suppresses **`Fix with AI`** on `Open edges` when `.stl`/`.off` meshes are imported (with an explanatory tooltip), passes `captureViewportSnapshot(false)` + extracted `cadAssetIds` on printability fixes, and refreshes `cadAssets` after thumbnail capture when CAD assets are referenced.
- **`ErrorBanner.tsx` & `LaserControls.css`:** `ErrorBanner` adds one-click **`Copy`**; `LaserControls.css` locks a permanent 2-row layout (`flex-basis: 100%` hint row) to prevent count-width layout shift. `ProjectPage.tsx` remains at 98 lines (`<= 100`).
