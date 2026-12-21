-- Relay state for the Anubis proof-of-work dance (release 2.3.0 "two-reader
-- verify"). Columns live on the challenge row so a PoW solution can only be
-- redeemed against the exact pending challenge it was issued for:
--   pow_id          the worker-issued Anubis challenge id (from begin)
--   pow_random_data the challenge's random data (the solver's input)
--   pow_difficulty  leading zero hex digits the solution must have
--   pow_spent       NULL until complete atomically spends the solution
--                   (NULL -> 1 in one UPDATE; 0 rows changed = double submit)
-- begin overwrites the three pow_* columns and resets pow_spent to NULL, so
-- each begin's solution is redeemable at most once. random data is public
-- challenge material, never a secret; it is purged with the row (always
-- within the 15-minute challenge TTL, via the daily cron's expiry delete).

ALTER TABLE verify_challenges ADD COLUMN pow_id TEXT;
ALTER TABLE verify_challenges ADD COLUMN pow_random_data TEXT;
ALTER TABLE verify_challenges ADD COLUMN pow_difficulty INTEGER;
ALTER TABLE verify_challenges ADD COLUMN pow_spent INTEGER;
