# 3DPrintSmith: CS 2610 Final Project Proposal

**Author:** Jacob Cardon (solo)
**Submission:** Zip file runnable with `npm install`, `npm run migrate`, `npm run client-dev`, and `npm run server-dev`

## Project Overview
3DPrintSmith lets anyone create 3D-printable models using **natural language** instead of learning traditional CAD software. Users describe what they want in plain English, with optional image or sketch attachments as context for vision-capable AI models. The AI writes **OpenSCAD** code that compiles in the browser into a live 3D preview and downloadable STL file. Users can edit the code directly, clean up uploaded images in-app, or re-prompt the AI to refine the design, backed by **version history** that can be browsed and rolled back anytime. Because LLMs writing OpenSCAD excel at geometric parts like brackets and enclosures but struggle with organic shapes, the app also supports optional **3D diffusion models** (Meshy, Tripo, or a self-hosted model) to generate watertight sculpted meshes like figurines.

## Features & Scope
- **Core:** Project dashboard (create, rename, delete); natural-language AI creation and re-prompting with optional image attachments; lightweight image editor (eraser, background cleanup, crop, brightness/contrast); in-browser 3D preview and STL download; version timeline with view and restore; encrypted AI provider settings.
- **Stretch:** User authentication (hashed passwords, session cookies, per-user ownership and API keys); publishing to a public community gallery with **Remix** (cloning a public design while tracking its origin); importing STL, OBJ, STEP, and SVG files; direct 3D tools (resize, drill holes, cut, text stamp, lay flat) and printability checks; version comparison; **Organic 3D** diffusion mode; dark mode.
- **Scope:** Right-sized for one person: one main studio editor plus simple CRUD views, relying on open-source rendering libraries and external AI APIs rather than writing a 3D engine from scratch. Stretch features plug into the same project and version model and can be cut without breaking the core.

## Target Audience & Team
- **Target Audience:** 3D-printer hobbyists who want custom functional parts, sculpted figurines, or remixable designs without learning CAD.
- **Team:** Solo project by Jacob Cardon, covering all frontend, backend, database, and AI work.

## Technical Requirements
- **Stack (no substitutions):** React SPA with React Router and Vite consuming an Express JSON API backed by PostgreSQL. Express serves JSON plus uploaded image/3D file downloads and the built SPA, never server-rendered HTML.
- **Building on CS 2610:** Extends React routing, layered Express MVC (routes, controllers, models/services), parameterized PostgreSQL queries, and bcrypt/cookie auth (for user accounts) with parent-linked version trees, encrypted secrets, browser 3D rendering, and modular structure built to scale.
- **React Views:** Core views are Dashboard, Settings, and Project Studio (images, files, AI prompt, 3D preview, code editor, versions). Auth and publishing add Login/Signup, Community Gallery, and Public Project views.
- **Express API Endpoints:** RESTful JSON routes around key resources such as `/api/projects`, `/api/projects/:id/versions`, `/api/projects/:id/images`, `/api/projects/:id/ai`, and `/api/settings`, expanding to `/api/auth`, `/api/explore`, CAD imports, and 3D diffusion for stretch goals.
- **Meaningful Database Use:** PostgreSQL stores all state: `projects`, `versions` (parent-linked edit tree holding code, prompts, and thumbnails), `images` with edit chains, encrypted AI settings, and join tables linking versions to assets. Auth and publishing extend this with `users`, `session`, ownership/visibility rules, and remix origin links.

## AI Use
- **Tools & Workflow:** I will use **Antigravity CLI** and build a reusable multi-agent **`factory` skill** to include in the repo as evidence. It coordinates **multi-harness agents**, using locally hosted models in **OpenCode** alongside Antigravity workers for implementation while **Antigravity** serves as coordinator and independent auditor/challenger agents. Using **spec-driven development** and **living documentation** (`SPEC.md`, `AGENTS.md`, `ARCHITECTURE.md`), workers build cleanly in isolated scopes while auditors try to break each milestone for bugs, security flaws, and regressions.
- **Delegation, TDD & Verification:** Agents handle scaffolding, migrations, Express layers, React components, and automated tests. I will lean heavily on **test-driven development** to guide and prove AI-written code with automated API, database, and browser tests rather than trusting generated code at face value. I will review architectural trade-offs and diffs step-by-step, enforce TypeScript and lint gates, and test every feature myself in the browser.
- **In-App AI:** Supports OpenAI-compatible multimodal LLMs (Gemini or a local model) for OpenSCAD plus an optional 3D diffusion provider for organic meshes. **Working grading API keys will be emailed directly to the instructor**; manual OpenSCAD editing, 3D preview, STL export, and version history also work without a key.
- **To Learn:** Running OpenSCAD and Three.js smoothly in the browser, how 3D diffusion APIs differ from LLMs, encrypting secrets in Node, and keeping a growing full-stack architecture clean.
- **Risks & Open Questions:**
  - *OpenSCAD and browser 3D:* AI code may fail to compile or render slowly on complex models, so I plan to surface compile errors with retry/manual editing and keep heavy work off the main UI thread.
  - *LLMs vs. 3D diffusion:* Code LLMs and 3D diffusion solve different problems, so I will need a clear UI boundary between the two.
  - *Security and scalability:* User-supplied AI URLs and keys introduce secret-storage, URL-safety, and upload-size risks to learn and test carefully.
  - *Documentation drift and staying in the loop:* With spec-driven development and fast multi-agent milestones, `SPEC.md`, `AGENTS.md`, and `ARCHITECTURE.md` can drift from the code or change without my awareness. I plan to keep core docs read-only during feature work, surface architecture changes at milestone boundaries, and review and approve doc updates myself.
