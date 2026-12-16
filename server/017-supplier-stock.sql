-- Keep the revision when a merchant removes a manual ceiling. A stale
-- edit must not overwrite an explicit decision to follow supplier stock.
ALTER TABLE upstream_stock ADD COLUMN follow_supplier INTEGER NOT NULL DEFAULT 0
  CHECK (follow_supplier IN (0,1) AND (follow_supplier=0 OR (paused=0 AND available=0)));
