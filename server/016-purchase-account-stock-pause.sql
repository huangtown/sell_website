-- Existing codes predate supplier binding. Never infer the account from the
-- credentials of whichever process happens to run the migration.
ALTER TABLE pickup_codes ADD COLUMN purchase_account TEXT
  CHECK (purchase_account IS NULL OR length(purchase_account)=64);
CREATE INDEX pickup_account ON pickup_codes(purchase_account,order_id);
CREATE TRIGGER pickup_account_immutable BEFORE UPDATE OF purchase_account ON pickup_codes
WHEN NEW.purchase_account IS NOT OLD.purchase_account
BEGIN
  SELECT RAISE(ABORT,'purchase account is immutable');
END;

-- Legacy queued orders may already have been attempted. Preserve attempts,
-- original request keys and supplier evidence for manual reconciliation.
INSERT INTO audit_log(action,subject,created_at,details)
SELECT 'upstream.purchase_review',j.order_id,CAST(unixepoch('subsec')*1000 AS INTEGER),
  json_object('errorCode','upstream_account_unverified','attempts',j.attempts,'previousError',j.error_code)
FROM upstream_purchase_jobs j WHERE j.state='queued'
  AND NOT EXISTS(SELECT 1 FROM order_refunds r WHERE r.order_id=j.order_id);
UPDATE upstream_purchase_jobs SET state='review',error_code='upstream_account_unverified',
  completed_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
WHERE state='queued' AND NOT EXISTS(
  SELECT 1 FROM order_refunds r WHERE r.order_id=upstream_purchase_jobs.order_id);
UPDATE delivery_jobs SET state='failed',last_error='原采购账户待核对。'
WHERE order_id IN (SELECT order_id FROM upstream_purchase_jobs WHERE error_code='upstream_account_unverified');

-- A deliberate stop survives refunds. Determine the last manual choice by
-- append order, not the current count (a refund may already have raised it).
ALTER TABLE upstream_stock ADD COLUMN paused INTEGER NOT NULL DEFAULT 0
  CHECK (paused IN (0,1) AND (paused=0 OR available=0));
WITH latest AS (
  SELECT subject,max(id) AS last_id FROM audit_log WHERE action='upstream.stock' GROUP BY subject
)
UPDATE upstream_stock SET paused=1,available=0,revision=revision+1
WHERE COALESCE((SELECT json_extract(a.details,'$.after') FROM latest l
  JOIN audit_log a ON a.id=l.last_id WHERE l.subject=upstream_stock.upstream_product_id),available)=0;
