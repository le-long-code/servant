-- SERVANT Multimedia Metadata Schema (PostgreSQL 17+)
-- Stores metadata, integrity hashes, quotas, and searchable extracted text only.
-- Binary bytes live in content-addressed local disk CAS or S3-compatible object storage.
-- Idempotent: safe to re-run after scripts/postgres-init/01-init-roles.sh.

CREATE SCHEMA IF NOT EXISTS media;

-- 1. Physical content-addressed blobs (deduplicated by SHA-256)
CREATE TABLE IF NOT EXISTS media.blobs (
  sha256 CHAR(64) PRIMARY KEY CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  storage_driver TEXT NOT NULL DEFAULT 'local-cas'
    CHECK (storage_driver IN ('local-cas', 's3-compatible')),
  storage_key TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  detected_mime TEXT NOT NULL,
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  page_count INTEGER CHECK (page_count IS NULL OR page_count >= 0),
  scan_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (scan_status IN ('pending', 'clean', 'quarantined')),
  extracted_text_tsv TSVECTOR,
  unreferenced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_media_blobs_tsv
  ON media.blobs USING GIN (extracted_text_tsv);

CREATE INDEX IF NOT EXISTS idx_media_blobs_gc
  ON media.blobs (unreferenced_at)
  WHERE unreferenced_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_media_blobs_scan_pending
  ON media.blobs (created_at)
  WHERE scan_status = 'pending';

-- 2. Logical project multimedia assets (soft-deletable & versioned)
CREATE TABLE IF NOT EXISTS media.assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace TEXT NOT NULL DEFAULT 'default'
    CHECK (workspace ~ '^[a-z0-9][a-z0-9_-]{0,48}$'),
  project_id TEXT NOT NULL DEFAULT '',
  virtual_path TEXT NOT NULL,
  blob_sha256 CHAR(64) NOT NULL REFERENCES media.blobs(sha256) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  declared_mime TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT 'agent',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_media_assets_active_path
  ON media.assets (workspace, project_id, virtual_path)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_blob
  ON media.assets (blob_sha256);

CREATE INDEX IF NOT EXISTS idx_media_assets_tags
  ON media.assets USING GIN (tags);

CREATE INDEX IF NOT EXISTS idx_media_assets_ws_updated
  ON media.assets (workspace, updated_at DESC)
  WHERE deleted_at IS NULL;

-- 3. Derived variants (thumbnails, WebP/AVIF, PDF page previews, video posters/HLS)
CREATE TABLE IF NOT EXISTS media.variants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_blob_sha256 CHAR(64) NOT NULL REFERENCES media.blobs(sha256) ON DELETE CASCADE,
  variant_kind TEXT NOT NULL,
  blob_sha256 CHAR(64) NOT NULL REFERENCES media.blobs(sha256) ON DELETE RESTRICT,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_blob_sha256, variant_kind)
);

-- 4. Resumable / direct-to-S3 upload sessions
CREATE TABLE IF NOT EXISTS media.upload_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace TEXT NOT NULL DEFAULT 'default'
    CHECK (workspace ~ '^[a-z0-9][a-z0-9_-]{0,48}$'),
  project_id TEXT NOT NULL DEFAULT '',
  virtual_path TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  expected_size BIGINT CHECK (expected_size IS NULL OR expected_size >= 0),
  expected_sha256 CHAR(64) CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[a-f0-9]{64}$'),
  storage_driver TEXT NOT NULL DEFAULT 'local-cas'
    CHECK (storage_driver IN ('local-cas', 's3-compatible')),
  storage_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'committed', 'expired', 'aborted')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_media_upload_sessions_open_exp
  ON media.upload_sessions (expires_at)
  WHERE status = 'open';

-- 5. Atomic per-workspace byte quotas (lock with SELECT ... FOR UPDATE on commit)
CREATE TABLE IF NOT EXISTS media.workspace_quotas (
  workspace TEXT PRIMARY KEY CHECK (workspace ~ '^[a-z0-9][a-z0-9_-]{0,48}$'),
  quota_bytes BIGINT NOT NULL DEFAULT 524288000 CHECK (quota_bytes > 0),
  used_bytes BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3-tier least-privilege grants matching scripts/postgres-init/01-init-roles.sh
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servant_ro') THEN
    GRANT USAGE ON SCHEMA media TO servant_ro;
    GRANT SELECT ON ALL TABLES IN SCHEMA media TO servant_ro;
    ALTER DEFAULT PRIVILEGES IN SCHEMA media GRANT SELECT ON TABLES TO servant_ro;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servant_rw') THEN
    GRANT USAGE ON SCHEMA media TO servant_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA media TO servant_rw;
    ALTER DEFAULT PRIVILEGES IN SCHEMA media
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO servant_rw;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'servant_admin') THEN
    GRANT ALL ON SCHEMA media TO servant_admin;
    GRANT ALL ON ALL TABLES IN SCHEMA media TO servant_admin;
  END IF;
END
$$;
