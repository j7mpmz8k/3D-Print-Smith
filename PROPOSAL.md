# PrintSmith — CS 2610 Final Project Proposal

**Author:** Jacob Cardon (solo) · **Submission:** Zip file (`npm install`, `npm run migrate`, `npm run client-dev`, `npm run server-dev`)

## Project Overview
PrintSmith turns photos, sketches, and plain-English descriptions into 3D-printable STL files. A user can upload a photo to make a lithophane, snap a picture of a paper sketch with measurements, or just describe a part ("phone stand, 80 mm wide, 15° tilt"). An AI model writes **OpenSCAD** code, which the browser renders to a 3D preview and STL download. Every change (AI edit, new image, eraser cleanup, manual tweak) is saved as a **version**, so users can browse history and roll back. I'm building it because going from an idea to a printable file today means learning CAD software. PrintSmith lets you skip that.

## Features
**Core**
- Accounts: sign up, log in, log out (bcrypt-hashed passwords, session cookies)
- Projects dashboard: create, rename, delete, set private/public
- Photo → lithophane/heightmap (generated as OpenSCAD `surface()` code, no AI needed)
- AI create/modify: text prompt and/or sketch image → OpenSCAD code; follow-up prompts edit the current version
- Mix modes freely: upload new images mid-project and reference them in prompts
- Lightweight image editing before use: eraser, crop, brightness/contrast
- 3D preview (three.js) + STL download, rendered in-browser with `openscad-wasm`
- Version history: timeline per project, view any version, restore it as a new version
- Explore gallery of public projects; **remix** copies a project into your account (tracks its origin)
- Per-user AI settings: API key (encrypted at rest, never sent to the client), base URL, model

**Stretch:** likes/favorites, side-by-side version diff, AI mesh generation (e.g., Meshy) for organic shapes, curved/cylindrical lithophanes, auto-retry when AI code fails to compile.

**Scope:** For one person, the core is the right size. It's one main editor plus a few simple CRUD views. The hardest parts (OpenSCAD rendering and AI calls) depend on existing libraries and an OpenAI-compatible API rather than custom geometry code. If I fall behind, the stretch goals can be dropped without breaking anything in the core.

## Target Audience
Hobbyists with 3D printers who don't know CAD. They'll use it to make custom parts, gifts (photo lithophanes), and to remix other users' designs.

## Team
Solo. I am responsible for all frontend, backend, database, and AI integration work.

## Technical Requirements
**Stack:** React SPA (React Router, Vite) → Express JSON API → PostgreSQL. Express only serves JSON (and the built SPA). **No substitutions.**
- **Views:** Login/Signup, Dashboard, Editor (image tools, prompt box, 3D preview, version timeline), Explore, Public Project page, Settings
- **Endpoints:** `/api/auth/{signup,login,logout,me}` · `/api/projects` (CRUD) · `/api/projects/:projectId/versions` (list, create, restore) · `/api/projects/:projectId/images` (upload, edit) · `/api/projects/:projectId/ai` (generate a new version) · `/api/projects/:projectId/remix` · `/api/explore` · `/api/settings/ai`
- **Tables:** `users` · `user_ai_settings` (1:1 users, encrypted key) · `projects` (FK owner, visibility, `remixed_from_version_id`) · `versions` (FK project, `parent_version_id` self-FK, OpenSCAD code, prompt, source type) · `images` (FK project, image data, `derived_from_image_id` for edits) · `version_images` (many-to-many)

**Meaningful database use:** All app state lives in Postgres. That includes versions linked to their parent versions (forming a tree of edits), image derivation chains, remix relationships between users' projects, ownership/visibility checks on every query, and encrypted per-user secrets.

## AI Use
- **Tools:** Antigravity CLI (agentic coding) for scaffolding, Express routes, migrations, React components, and tests.
- **Verification:** I review every diff and test each feature by hand in the browser. I'll also write API tests for auth and ownership rules and print real models to confirm the STLs are valid.
- **In-app AI:** any OpenAI-compatible endpoint. I'll develop against my self-hosted model; graders can use a free Gemini key (README will explain). Non-AI features work without a key.
- **To learn:** OpenSCAD basics, `openscad-wasm`, three.js/react-three-fiber, encrypting secrets in Node.
- **Risks / open questions:** AI may write OpenSCAD that doesn't compile (I'll show the error and let the user retry or edit the code); in-browser render speed on large heightmaps (I'll downscale images); output quality from a local model.
