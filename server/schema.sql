CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('buyer','owner','operations','support','finance')),
  balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  listed INTEGER NOT NULL CHECK (listed IN (0,1)),
  position INTEGER NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data))
) STRICT;

CREATE TABLE delivery_rules (
  product_id TEXT NOT NULL REFERENCES products(id),
  sku_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('shared','stock')),
  title TEXT NOT NULL,
  note TEXT NOT NULL,
  columns TEXT NOT NULL CHECK (json_valid(columns)),
  template TEXT CHECK (template IS NULL OR json_valid(template)),
  PRIMARY KEY (product_id,sku_id)
) STRICT;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at INTEGER NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
  UNIQUE (user_id,request_id)
) STRICT;
CREATE INDEX orders_user_created ON orders(user_id,created_at DESC);
CREATE INDEX orders_created ON orders(created_at DESC);

CREATE TABLE stock (
  id INTEGER PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  sku_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  state TEXT NOT NULL CHECK (state IN ('available','reserved','issued','withdrawn')),
  order_id TEXT REFERENCES orders(id),
  UNIQUE(product_id,sku_id,fingerprint)
) STRICT;
CREATE INDEX stock_ready ON stock(product_id,sku_id,state,position,id);
CREATE INDEX stock_order ON stock(order_id);

CREATE TABLE delivery_jobs (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  state TEXT NOT NULL CHECK (state IN ('queued','delivered','failed')),
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  completed_at INTEGER,
  reserved TEXT NOT NULL CHECK (json_valid(reserved)),
  result TEXT CHECK (result IS NULL OR json_valid(result))
) STRICT;
CREATE INDEX jobs_ready ON delivery_jobs(state,run_after,order_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  content BLOB NOT NULL
) STRICT;
CREATE INDEX attachments_order ON attachments(order_id);

CREATE TABLE recharges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  request_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','expired','credited','review')),
  paid_at INTEGER,
  provider_ref TEXT,
  UNIQUE(user_id,request_id),
  UNIQUE(channel,provider_ref)
) STRICT;
CREATE INDEX recharges_user ON recharges(user_id,created_at DESC);
CREATE INDEX recharges_created ON recharges(created_at DESC);

CREATE TABLE payment_receipts (
  channel TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  recharge_id TEXT NOT NULL REFERENCES recharges(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  recorded_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('credited','review')),
  PRIMARY KEY(channel,provider_ref)
) STRICT;

CREATE TABLE wallet_entries (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('credit','purchase')),
  ref TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (kind,ref)
) STRICT;
CREATE INDEX wallet_user ON wallet_entries(user_id,id DESC);

CREATE TABLE store_options (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL CHECK (json_valid(data))
) STRICT;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- Legacy ticket records are retained. Human customer service uses the store's contact setting.
CREATE TABLE support_cases (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  state TEXT NOT NULL CHECK (state IN ('open','answered','closed')),
  message TEXT NOT NULL,
  reply TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX support_order ON support_cases(order_id,created_at DESC);
