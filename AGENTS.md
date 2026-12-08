# 3DPrintSmith — Agent & Coding Standards (`AGENTS.md`)

> Read this file and `ARCHITECTURE.md` before writing code. For full product requirements and locked decisions, see `SPEC.md`. Do not modify `PROPOSAL.md` (approved course record).

---

## 1. Commands & Verification Gates

Every change must pass these commands from the repo root:

| Command | Purpose |
|---|---|
| `npm install` | Install all root/client/server dependencies |
| `npm run migrate` | Create `printsmith` DB if missing, apply pending `server/migrations/*.sql` |
| `npm run client-dev` | Start Vite dev server on `:5173` (proxies `/api` → `:3000`) |
| `npm run server-dev` | Start Express API via `tsx watch --env-file=.env server/index.ts` on `:3000` |
| `npm run start` | Run production Express API + static `dist/` SPA (`NODE_ENV=production`) |
| `npm run seed` | Optional: seed the `demo` user and 3 sample public projects |
| `npm run typecheck` | Run `tsc --noEmit` (`strict: true`) — must pass with 0 errors |
| `npm run lint` | Run `eslint --no-error-on-unmatched-pattern client server` — must pass with 0 errors |
| `npm run build` | Build production Vite SPA into `dist/` |
| `npm test` | Run `tsx --test --test-concurrency=1 server/tests/*.test.ts` (375 tests / 95 suites across 33 test files) |
| `npm run test:e2e` | Run 12-journey Playwright Chromium E2E suite (`server/e2e/smoke.ts`) against `TEST_DATABASE_URL` |

**Rubric constraint:** No Docker. PostgreSQL is the only non-npm dependency. The four commands `npm install`, `npm run migrate`, `npm run client-dev`, and `npm run server-dev` must work cleanly from a fresh zip extraction.

---

## 2. Privacy & Security Rules (Hard Stops)

- **NEVER** inspect, read, view, parse, print, edit, or log `.env` or any file matching `*.env*`.
- **NEVER** run terminal commands (`cat`, `grep`, `awk`, `head`, `tail`, etc.) targeting `.env` files. Read `.env.example` when you need environment variable names.
- **Parameterized SQL only** (`$1, $2, ...`) — never interpolate user input into SQL strings.
- **Never expose API keys:** `user_ai_settings` and `user_mesh_ai_settings` keys are encrypted at rest (AES-256-GCM via `CryptoService`), decrypted only inside an active LLM/mesh request, never logged, and never returned in API responses (only `hasKey` and `keyLast4`). `ai_requests` rows for `request_kind = 'mesh'` record only provider/mode metadata, status, latency, and secret-redacted errors (zero raw prompt or image bytes persisted).
- **Private projects return `404` (never `403`)** to non-owners so existence is not leaked.
- **Every query** touching projects, versions, images, or CAD assets must enforce ownership or `visibility = 'public'`.
- **SSRF, CSRF, rate limits & quotas:** Outbound AI HTTP calls validate URLs and pin DNS IPv4/IPv6 addresses via `server/services/urlSafety.ts` (`createPinnedSafeFetch`); mutating `/api` routes enforce `csrfGuard` (`aiModelsCsrfGuard` on `GET /api/settings/ai/models`); auth, write, and AI routes use sliding-window `RateLimiter`; `storageQuotas.ts` enforces per-user/project count and 250 MB `bytea` limits; `/api/*` and production private binary assets return `Cache-Control: no-store`.

---

## 3. TypeScript & Coding Style Standards

- **Strict TypeScript, zero `any`:** `"strict": true` everywhere. Never write explicit `: any` or `as any` (enforced by `npm run lint`).
- **Single return types & typed errors:**
  - Prefer a single concrete return type per function/method rather than union return types (e.g., `Promise<Project>`, not `Promise<Project | ErrorResult>`).
  - Signal failure paths by throwing `AppError` subclasses (`NotFoundError`, `BadRequestError`, `UnauthorizedError`, `ConflictError`, `UpstreamError`) from `server/errors.ts` (and `ApiError` in `client/src/api/httpClient.ts`).
  - Use `| null` return types **only** when absence is a normal, expected lookup outcome (e.g., `findByUsername`, `getAiSettings` when unconfigured).
- **Deep modules & OOP:**
  - Model stateful or cohesive subsystems as classes or deep modules with narrow public methods that hide SQL, crypto, OpenSCAD parsing, HTTP, canvas, or worker internals.
  - Export **only** what other files actually import. Group private helpers above public exports. Treat ~250–300 lines as a soft review flag on non-page modules and split proactively when mixing distinct responsibilities.
- **Procedural clarity over terse/clever syntax:**
  - Use plain `for...of` loops (with `.entries()` when an index is needed, rather than C-style `for (let i = 0; ...)`).
  - Always use `{ }` curly braces on every `if` statement (enforced by ESLint `curly`).
  - Use `switch` over chained `if` comparisons when matching one variable against multiple values.
  - Use dot notation (`const user = useAuth().user`) over single-item `{ }` destructuring (multi-item destructuring is fine).
  - Avoid `.reduce()` chains, nested ternaries, `??`, `?.` chains, `readonly`, and `as const` lookup objects.
  - Do not add optional `?` parameters/properties or speculative default parameter values (`= 0`, `= null`) unless an existing call site omits them or a framework type requires it.
  - Prefer `class` (state + behavior) or `interface` (single shape) over `type` aliases unless a top-level union (`|`) requires `type`. Omit redundant local variable annotations that TypeScript already infers.
- **Standard SQL:**
  - Prefer straightforward top-to-bottom SQL (`SELECT` → check → `DELETE`, `COUNT(...)` converted with `Number(...)` in TypeScript) over Postgres-specific cast shortcuts (`::int`) or single-statement micro-optimizations.
  - Skip speculative `BEGIN`/`COMMIT`/`ROLLBACK` transaction boilerplate and redundant `unknown`/`typeof` runtime validators when simpler queries and controlled inputs suffice.
- **Naming & Frontend discipline:**
  - Use specific, self-explanatory names (`projectId`, `versionId`, `imageId` — not bare `id`), never rename concepts across layers, and trim user text inputs before saving/sending.
  - Reset component/hook state whenever route params (`projectId`) change.
  - Keep React page files short (~50–100 lines). Put `fetch()` calls exclusively in `client/src/api/`, non-UI browser logic in `client/src/lib/`, shared state and named actions in `client/src/contexts/` & `client/src/hooks/` (using functional `setState((current) => ...)`), and self-contained interactive pieces (with `submitting`/`deleting` double-click guards and error banners) in `client/src/components/`.
  - Plain CSS only: one global stylesheet with CSS custom properties plus per-component `.css` files.
- **Full-file sweep:** After editing a file, re-read it top-to-bottom to remove dead guards, orphaned defaults, duplicate checks already handled by middleware, and unused imports.

---

## 4. Architecture Guardrails

- **Backend (Layered API MVC):** `routes/` → `controllers/` → `models/` & `services/` (plus `middleware/`, `sessionHelpers.ts`, `models/storageQuotas.ts`, `models/textValidation.ts`, `models/aiSettingsValidation.ts`).
  - Routes contain only URL wiring and middleware (including `meshAiRoutes.ts` for `/api/settings/mesh-ai` and `/api/projects/:projectId/mesh-ai`).
  - Controllers contain only HTTP input parsing, delegating to models/services, and writing status + JSON responses (never raw SQL; includes `ImageController.destroy`, `CadAssetController` thumbnail/destroy, `SettingsController.getUsage` `?kind=llm|mesh`, `AiController` geometry image auto-merge, and `meshAiController.ts` with mesh usage logging & `<slug>-3d.stl`/`glb` filenames).
  - Models own SQL queries and DB integrity rules (`version_number`, `geometry`/CAD link derivation, SQL-side remix cloning, storage quotas including `cad_assets.thumbnail`, `ImageModel.delete`/`CadAssetModel.delete` `409 Conflict` guards, `CadAssetModel` thumbnail storage/fallback, `AiSettingsModel`, `MeshAiSettingsModel`, `AiRequestModel` `request_kind` + `averageLatencyMs`, and shared `aiSettingsValidation.ts`).
  - Services own non-DB or external logic (`CryptoService`, `AiService` + submodules including `aiPromptBuilder.ts` Rule #11, `MeshAiService` + `meshAiProviders.ts` + `meshAiHttp.ts`, 1,000-char redacted error detail caps, `ScadParser`, `urlSafety` preferring IPv4 `127.0.0.1` for `localhost`, `cadValidation`, `imageHeader`).
  - Only `GET /api/images/:imageId`, `GET /api/versions/:versionId/thumbnail`, `GET /api/cad-assets/:cadAssetId` (`application/octet-stream` + `attachment` + `nosniff`), and `GET /api/cad-assets/:cadAssetId/thumbnail` (`image/png` + `nosniff`) return raw binary bytes. Every other endpoint (including uploads and all error responses) returns JSON.
- **Frontend (Layered MVVM-style):** strictly one-way imports:
  `client/src/api/` & `client/src/lib/` → `client/src/contexts/` & `client/src/hooks/` → `client/src/components/` → `client/src/pages/`.
  - Files in `api/` (`meshAiApi.ts`, etc.) and `lib/` (`cadThumbnail.ts`, etc.) must have **zero React imports**.
  - Export shared interfaces from the `api/` module, hook, or context that owns them (no separate `types/` folder); includes `useMeshAiSettings.ts`, `MeshAiSettingsForm.tsx`, `OrganicMeshPanel.tsx`, and `CadAssetThumb.tsx`.
  - Keep page components under ~100 lines (`ProjectPage.tsx` = 98 lines).

---

## 5. Testing Standards (Public-Boundary / Black-Box)

- Test behavior through **public boundaries only**:
  - Backend routes via `supertest` against the real Express app (`server/app.ts`) and a real test PostgreSQL database.
  - Deep domain modules (`CryptoService`, `ScadParser`, `AiService`, `LithophaneGenerator`) via their public methods.
- **Never** mock internal classes, models, or SQL queries, and never test private helpers.
- The **only** test double allowed is an injected HTTP/fetch stub at the external LLM boundary in `AiService` so AI tests run offline and deterministically.
- Never fake, skip, or hardcode test assertions to make a suite pass.

---

## 6. Known Repo Pitfalls

1. **Circular FK (`projects` ↔ `versions`):** `projects.remixed_from_version_id` references `versions`, and `versions.project_id` references `projects`. Create both tables first in `001_init.sql`, then add `remixed_from_version_id` FK with `ALTER TABLE`.
2. **`version_images` & `version_cad_assets` constraints:** `version_images` primary key MUST be `(version_id, image_id, role)` so one image can act as both `reference` and `geometry` on the same version. Both `version_images.image_id` and `version_cad_assets.cad_asset_id` FKs MUST be `DEFERRABLE INITIALLY DEFERRED` (applied in `004_defer_asset_fks.sql`), because PostgreSQL fires `AFTER DELETE` RI cascade triggers in lexicographical `tgname` OID order (`RI_ConstraintTrigger_a_<oid>` as text), so `cad_assets`/`images` can cascade before `versions` during `DELETE FROM projects`; deferring to commit lets project cascades finish cleanly while still blocking standalone deletion of a referenced asset (handled by `ImageModel.delete` and `CadAssetModel.delete` pre-checks + `23503` catch → `409 Conflict`).
3. **Session table in migration:** Create the `connect-pg-simple` `session` table directly in `001_init.sql` (do not rely on runtime auto-creation) so `npm run migrate` is the sole DB setup command.
4. **Express + Vite proxy:** Vite runs on `:5173` and proxies `/api` to `:3000`. Session cookies use `httpOnly: true`, `sameSite: 'lax'`, and `credentials: 'include'` (or same-origin proxy path `/api/...`).
5. **OpenSCAD in the browser (verified in the Milestone 2 spike):** use `@lofcz/openscad-wasm` (not `openscad-wasm@0.0.4`, which lacks Manifold) with `--backend=manifold --export-format=binstl`, a fresh instance per render, and copy `FS.readFile` output via `.slice().buffer` before transferring. `surface(invert = true)` makes dark pixels thick but spans Z `[-100.608, +0.392]` and maps pixels to `[0..w-1] x [0..h-1]`, so the SPEC §8 template is wrong as written. Use: `translate([0,0,min_t]) scale([width/(img_w-1), depth/(img_h-1), (max_t-min_t)/100]) translate([0,0,100-100/255]) surface(file="img_<id>.png", invert=true);` unioned with `cube([width, depth, min_t]);` (bounds `[0..width] x [0..depth] x [0..max_t]`).
6. **Large LLM payloads:** Downscale reference images on the client to ≤ 1024 px on the long side before upload; downscale lithophane images to ≤ 300 px grayscale with transparency flattened to white.
7. **Node.js 26 HTTP abort listener (`req.on('close')` vs `res.on('close')`):** In Node 26, `req.on('close')` fires as soon as `express.json()` finishes reading the request body, prematurely aborting active requests. Wire client-disconnect cancellation to `res.on('close', () => { if (!res.writableEnded) { abortController.abort(); } })` and remove the listener with `res.off('close', onClose)` in `finally`.
8. **ESLint `no-unsafe-finally`:** Never put `return` inside `finally` blocks; guard state cleanup with a positive condition (`if (projectIdRef.current === targetProjectId) { ... }`).
9. **`ProjectPage.tsx` line ceiling:** `ProjectPage.tsx` is at 98 lines (100-line ceiling). Extract helpers or subcomponents into `client/src/components/` or `client/src/hooks/` rather than growing `ProjectPage.tsx` past 100 lines.
10. **No `backdrop-filter` over the WebGL canvas:** `backdrop-filter: blur(...)` on modals layered over the continuously rendering R3F WebGL canvas freezes software-composited browsers (7–10 s per interaction). Use a plain translucent `--modal-backdrop` color instead.
11. **R3F `<Canvas>` inside flex viewports:** Placing `@react-three/fiber` `<Canvas>` directly inside a flex container that only sets `min-height` collapses the canvas to its 150 px intrinsic height and can widen CSS Grid tracks on resize. Wrap `<Canvas>` in a `position: absolute; inset: 0` container inside the `position: relative` viewport.
12. **`occt-import-js` Vite bundling (verified in Milestone 7 spike & E2E):** Keep `include: ['occt-import-js']` in `vite.config.ts` `optimizeDeps` (and do **NOT** add it to `exclude`) — unlike ESM `@lofcz/openscad-wasm`, `occt-import-js` is CJS/UMD and needs Vite dev pre-bundling at startup so the first `.step`/`.iges`/`.brep` upload on a cold `.vite` cache never triggers an HMR full-page reload. Load its WASM via `import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url'` + `locateFile` inside a lazy ES Web Worker (`client/src/workers/occtImportWorker.ts`), and note `mesh.attributes.position.array` / `index.array` are plain JS `Array<number>`s.
13. **Three.js `DOMParser` loaders & `ArrayBuffer` strict types:** `ThreeMFLoader`, `AMFLoader`, and `ColladaLoader` call `new DOMParser()` and must run on the main thread (not in Web Workers). Copy `DataView` / `Uint8Array` views into a fresh `Uint8Array(byteLength).buffer` when passing to `STLLoader.parse` under strict TS (`ArrayBuffer | SharedArrayBuffer`).
14. **Vite proxy `Sec-Fetch-Site: same-origin` CSRF handling (`server/middleware/csrfGuard.ts`):** In dev, Vite proxies `/api` from `:5173` to `:3000`, so `Origin` is `:5173` while `Host` is `:3000`. `csrfGuard` trusts `Sec-Fetch-Site: same-origin` when `APP_ORIGIN` is unset and validates `Origin`/`Referer` strictly against `APP_ORIGIN` in production; `aiModelsCsrfGuard` blocks cross-origin/navigation requests on `GET /api/settings/ai/models`.
15. **`stripOpenScadDynamicAssetGlob()` in `vite.config.ts`:** `@lofcz/openscad-wasm/openscad.js` has a `new URL(\`./\${path}\`, import.meta.url).href` fallback that triggers Vite's asset glob over the entire package. Keep `stripOpenScadDynamicAssetGlob()` in both root `plugins` and `worker.plugins` so Vite does not emit duplicate 8 MB font/asset chunks.
16. **`BOSL2` / `MCAD` directive hoisting & fonts:** `scadTransforms.ts` (`__ps_edit_<N>()`) must hoist top-level `include`/`use` directives and Customizer parameters to file scope so nested 3D edits never trap library includes inside a module. `openscadWorker.ts` lazily mounts `@lofcz/openscad-wasm/fonts` whenever `BOSL2` or `text(` (including `Text Stamp`) is detected, alongside lazy `@lofcz/openscad-wasm/mcad` and `/libraries/bosl2.zip` (`fetchStaticBytes`).
17. **`pg.Pool` `'error'` listener & graceful shutdown:** Attach `pool.on('error', ...)` (`server/db.ts`) with `connectionTimeoutMillis`, `idleTimeoutMillis`, and `statement_timeout` so idle backend disconnects never crash Node; close session pruning and DB pools cleanly on `SIGTERM`/`SIGINT` via `createManagedApp().close()`.
18. **`localhost` dual-stack IPv4 preference (`server/services/urlSafety.ts`):** When `allowLoopbackResolution` is active for `localhost`, `resolveAndValidateHost` prefers IPv4 (`127.0.0.1`) over IPv6 (`::1`) so IPv4-only local AI/mesh servers do not fail with `ECONNREFUSED [::1]`.
19. **Offscreen WebGL thumbnail disposal (`client/src/lib/cadThumbnail.ts`):** `renderStlThumbnailPng` must call `renderer.dispose()` and `renderer.forceContextLoss()` in `finally` so offscreen 160×120 CAD thumbnail captures never exhaust browser WebGL contexts alongside the main R3F `<Canvas>`.

---

## 7. Factory Worker Rules

- Edit **only** the files/directories explicitly assigned in your brief.
- Treat `AGENTS.md`, `ARCHITECTURE.md`, `SPEC.md`, and `PROPOSAL.md` as **read-only** during worker tasks. Report any architectural changes, interface adjustments, or newly discovered pitfalls back to the Coordinator in your final summary.
- Run `npm run typecheck`, `npm run lint`, and relevant `npm test` commands before reporting completion, and include real command output in your summary.
