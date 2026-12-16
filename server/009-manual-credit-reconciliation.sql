ALTER TABLE wallet_adjustments ADD COLUMN source_channel TEXT NOT NULL DEFAULT 'manual'
  CHECK (source_channel IN ('manual','alipay','wechat'));
ALTER TABLE wallet_adjustments ADD COLUMN provider_ref TEXT;
CREATE UNIQUE INDEX wallet_adjustment_provider_ref ON wallet_adjustments(source_channel,provider_ref)
  WHERE provider_ref IS NOT NULL;
ALTER TABLE channel_statement_rows ADD COLUMN related_provider_ref TEXT;
ALTER TABLE channel_statement_rows ADD COLUMN funding_adjustment_id TEXT REFERENCES wallet_adjustments(id);
