ALTER TABLE audit_log ADD COLUMN details TEXT CHECK (details IS NULL OR json_valid(details));
CREATE INDEX audit_log_created ON audit_log(created_at DESC,id DESC);
CREATE INDEX audit_log_action_created ON audit_log(action,created_at DESC,id DESC);
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT,'audit records are immutable');
END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT,'audit records are immutable');
END;
