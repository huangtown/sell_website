CREATE TABLE pickup_revocations (
  order_id TEXT PRIMARY KEY REFERENCES pickup_codes(order_id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER pickup_revocations_no_update BEFORE UPDATE ON pickup_revocations
BEGIN
  SELECT RAISE(ABORT,'pickup revocations are immutable');
END;

CREATE TRIGGER pickup_revocations_no_delete BEFORE DELETE ON pickup_revocations
BEGIN
  SELECT RAISE(ABORT,'pickup revocations are immutable');
END;

CREATE TRIGGER revoked_no_purchase BEFORE INSERT ON upstream_purchase_jobs
WHEN NEW.state IN ('queued','processing')
  AND EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'pickup code revoked');
END;

CREATE TRIGGER revoked_no_resume BEFORE UPDATE OF state ON upstream_purchase_jobs
WHEN NEW.state IN ('queued','processing')
  AND EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'pickup code revoked');
END;
