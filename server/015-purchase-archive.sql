-- Immutable supplier receipts are distinct from the customer-facing delivery.
CREATE TABLE upstream_purchase_archive (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES upstream_purchase_jobs(order_id),
  attempt INTEGER NOT NULL CHECK(attempt>=0),
  source TEXT NOT NULL CHECK(source IN ('upstream','mock','manual','legacy')),
  state TEXT NOT NULL CHECK(state IN ('succeeded','review','retry','interrupted','late','unknown')),
  purchase_reference TEXT,
  http_status INTEGER,
  error_code TEXT,
  response_json TEXT,
  response_hash TEXT,
  redacted INTEGER NOT NULL DEFAULT 0 CHECK(redacted IN (0,1)),
  actor_id TEXT REFERENCES users(id),
  recorded_at INTEGER NOT NULL
) STRICT;
CREATE INDEX purchase_archive_date ON upstream_purchase_archive(recorded_at DESC,id DESC);
CREATE INDEX purchase_archive_state ON upstream_purchase_archive(state,recorded_at DESC,id DESC);
CREATE INDEX purchase_archive_order ON upstream_purchase_archive(order_id,id);
CREATE INDEX purchase_archive_reference ON upstream_purchase_archive(purchase_reference);
CREATE TRIGGER purchase_archive_no_update BEFORE UPDATE ON upstream_purchase_archive
BEGIN
  SELECT RAISE(ABORT,'purchase archive is immutable');
END;
CREATE TRIGGER purchase_archive_no_delete BEFORE DELETE ON upstream_purchase_archive
BEGIN
  SELECT RAISE(ABORT,'purchase archive is immutable');
END;
