CREATE TABLE IF NOT EXISTS vouchers (
  id BIGSERIAL PRIMARY KEY,
  voucher_code VARCHAR(64) NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT 'Promo Voucher',
  promo_value NUMERIC(12,2) NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL DEFAULT 'available',
  expires_at TIMESTAMPTZ NULL,
  claimed_by_name TEXT NULL,
  claimed_by_phone TEXT NULL,
  claimed_by_email TEXT NULL,
  claimed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT vouchers_status_check CHECK (status IN ('available', 'claimed'))
);

CREATE INDEX IF NOT EXISTS idx_vouchers_status ON vouchers(status);
CREATE INDEX IF NOT EXISTS idx_vouchers_created_at ON vouchers(created_at DESC);
