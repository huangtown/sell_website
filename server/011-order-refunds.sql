-- A refund is the terminal state of one purchase. Keep the original debit,
-- pickup code and supplier history available for reconciliation.
CREATE TABLE order_refunds (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  adjustment_id TEXT NOT NULL UNIQUE REFERENCES wallet_adjustments(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  actor_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  confirmed_not_purchased INTEGER NOT NULL CHECK (confirmed_not_purchased IN (0,1)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TRIGGER order_refunds_no_update BEFORE UPDATE ON order_refunds
BEGIN
  SELECT RAISE(ABORT,'order refunds are immutable');
END;
CREATE TRIGGER order_refunds_no_delete BEFORE DELETE ON order_refunds
BEGIN
  SELECT RAISE(ABORT,'order refunds are immutable');
END;

-- The worker checks the refund marker before claiming a job. Also refuse
-- stale writes from an in-flight or out-of-date process.
CREATE TRIGGER refunded_no_purchase BEFORE INSERT ON upstream_purchase_jobs
WHEN EXISTS (SELECT 1 FROM order_refunds WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'refunded order');
END;
CREATE TRIGGER refunded_no_resume BEFORE UPDATE OF state ON upstream_purchase_jobs
WHEN NEW.state IN ('queued','processing','succeeded')
  AND EXISTS (SELECT 1 FROM order_refunds WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'refunded order');
END;
CREATE TRIGGER refunded_no_delivery BEFORE UPDATE OF state ON delivery_jobs
WHEN NEW.state='delivered' AND EXISTS (SELECT 1 FROM order_refunds WHERE order_id=NEW.order_id)
BEGIN
  SELECT RAISE(ABORT,'refunded order');
END;
