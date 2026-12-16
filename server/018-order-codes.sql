-- Historical receipt bodies and their original reference column are immutable.
-- Keep the exact nested code and a previously searchable legacy alias separately.
CREATE TABLE upstream_order_codes (
  archive_id INTEGER PRIMARY KEY REFERENCES upstream_purchase_archive(id),
  order_code TEXT NOT NULL CHECK(length(order_code) BETWEEN 1 AND 120),
  legacy_reference TEXT
) STRICT;
CREATE INDEX upstream_order_codes_code ON upstream_order_codes(order_code COLLATE NOCASE);
CREATE VIEW upstream_archive_lookup AS
  SELECT a.*,COALESCE(c.order_code,a.purchase_reference) AS resolved_reference,c.legacy_reference
  FROM upstream_purchase_archive a LEFT JOIN upstream_order_codes c ON c.archive_id=a.id;
