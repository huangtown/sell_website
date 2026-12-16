-- Earlier revocation reasons were marked internal in the merchant UI.
ALTER TABLE pickup_revocations ADD COLUMN closure_note TEXT NOT NULL
  DEFAULT '提货码已作废，订单已结束。' CHECK (length(closure_note) BETWEEN 1 AND 500);

-- Finish only outstanding revocations. Preserve historical deliveries and refunds.
UPDATE upstream_purchase_jobs AS j SET state='failed',completed_at=v.created_at
FROM pickup_revocations v WHERE j.order_id=v.order_id AND j.state IN ('review','failed')
  AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_id=j.order_id);
UPDATE delivery_jobs AS d SET state='failed',completed_at=v.created_at,last_error='提货码已作废，订单已结束。'
FROM pickup_revocations v JOIN upstream_purchase_jobs j ON j.order_id=v.order_id
WHERE d.order_id=v.order_id AND j.state='failed' AND d.state<>'delivered'
  AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_id=d.order_id);
UPDATE checkout_attempts AS c SET seen_at=v.created_at
FROM pickup_revocations v JOIN orders o ON o.id=v.order_id
JOIN upstream_purchase_jobs j ON j.order_id=v.order_id
WHERE j.state='failed' AND c.id=o.request_id AND c.user_id=o.user_id AND c.seen_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_id=v.order_id);

-- Version 20 already prevents automatic retries. Also reject manual completion
-- from an outdated application or an operator with an old review form open.
CREATE TRIGGER revoked_no_manual_resolution BEFORE UPDATE OF state ON upstream_purchase_jobs
WHEN NEW.state IN ('review','succeeded')
  AND EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'pickup code revoked');
END;
CREATE TRIGGER revoked_no_delivery BEFORE UPDATE OF state ON delivery_jobs
WHEN NEW.state IN ('queued','delivered')
  AND EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'pickup code revoked');
END;
