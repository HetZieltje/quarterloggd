-- 0014: ratings_count recount for the 0012/0013 rollout window.
--
-- Between applying 0013 and deploying the worker that stopped maintaining
-- users.ratings_count in app code, the two mechanisms overlap: a row inserted
-- while both are live is counted twice, and a row inserted while neither is
-- live is not counted at all. Nothing else ever recomputes the count (0012's
-- backfill is the only other recount), so the drift would be permanent and
-- the per-user cap and the read-tier corpus size would be wrong for good.
--
-- Run this AFTER the worker deploy. It is a plain recount from the rows
-- themselves, so it is idempotent and safe to re-run at any time.
UPDATE users SET ratings_count = (
  SELECT COUNT(*) FROM ratings WHERE ratings.user_id = users.id
);