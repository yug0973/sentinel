-- 0002: distinguish "certificate expires within ssl_warn_days" from an
-- already-expired certificate (§4.1 ssl probe). Forward-only.
-- ADD VALUE is permitted inside a transaction on PostgreSQL 12+; the new
-- value is not used in this transaction.

ALTER TYPE error_class ADD VALUE IF NOT EXISTS 'tls_expiring' AFTER 'tls_expired';
