-- 001_init.sql: full initial PrintSmith schema (SPEC.md section 4).
-- Applied by server/migrate.ts in filename order; applied files are tracked
-- in schema_migrations, so this file only ever runs once per database.

CREATE TABLE users (
  user_id       serial PRIMARY KEY,
  username      text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_ai_settings (
  user_id            integer PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  base_url           text NOT NULL,
  model              text NOT NULL,
  api_key_ciphertext text,
  api_key_iv         text,
  api_key_tag        text,
  api_key_last4      text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- remixed_from_version_id intentionally has no inline FK here: the circular
-- reference to versions is added with ALTER TABLE below, once versions exists.
CREATE TABLE projects (
  project_id              serial PRIMARY KEY,
  owner_user_id           integer NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  title                   text NOT NULL,
  description             text NOT NULL DEFAULT '',
  visibility              text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  remixed_from_version_id integer,
  published_at            timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE versions (
  version_id        serial PRIMARY KEY,
  project_id        integer NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  parent_version_id integer REFERENCES versions(version_id) ON DELETE SET NULL,
  version_number    integer NOT NULL,
  scad_code         text NOT NULL,
  source            text NOT NULL CHECK (source IN ('lithophane', 'ai', 'manual', 'restore', 'remix', 'image_edit', 'blank')),
  prompt            text,
  thumbnail_png     bytea,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, version_number)
);

-- Circular FK: added after both projects and versions exist.
ALTER TABLE projects
  ADD CONSTRAINT projects_remixed_from_version_id_fkey
  FOREIGN KEY (remixed_from_version_id) REFERENCES versions(version_id) ON DELETE SET NULL;

CREATE TABLE images (
  image_id              serial PRIMARY KEY,
  project_id            integer NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  derived_from_image_id integer REFERENCES images(image_id) ON DELETE SET NULL,
  original_filename     text NOT NULL,
  mime_type             text NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  width                 integer NOT NULL,
  height                integer NOT NULL,
  data                  bytea NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);

-- PRIMARY KEY includes role so one image can be both reference and geometry on
-- the same version. image_id uses the default NO ACTION (not RESTRICT): it is
-- checked at end of statement, so deleting a project cascades cleanly while
-- standalone deletion of a referenced image is still blocked.
CREATE TABLE version_images (
  version_id integer NOT NULL REFERENCES versions(version_id) ON DELETE CASCADE,
  image_id   integer NOT NULL REFERENCES images(image_id),
  role       text NOT NULL CHECK (role IN ('geometry', 'reference')),
  PRIMARY KEY (version_id, image_id, role)
);

CREATE TABLE ai_requests (
  ai_request_id serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  project_id    integer NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  version_id    integer REFERENCES versions(version_id) ON DELETE SET NULL,
  prompt        text NOT NULL,
  model         text NOT NULL,
  status        text NOT NULL CHECK (status IN ('success', 'error')),
  raw_response  text,
  error_message text,
  duration_ms   integer,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- connect-pg-simple session table, created here so npm run migrate is the sole
-- DB setup command (connect-pg-simple table auto-creation stays off).
CREATE TABLE session (
  sid    varchar NOT NULL PRIMARY KEY,
  sess   json NOT NULL,
  expire timestamp(6) NOT NULL
);

CREATE INDEX IDX_session_expire ON session (expire);

CREATE INDEX idx_projects_owner_user_id ON projects (owner_user_id);
CREATE INDEX idx_projects_visibility_published_at ON projects (visibility, published_at DESC);
CREATE INDEX idx_versions_project_id_version_number ON versions (project_id, version_number DESC);
CREATE INDEX idx_images_project_id ON images (project_id);
CREATE INDEX idx_ai_requests_project_id ON ai_requests (project_id);