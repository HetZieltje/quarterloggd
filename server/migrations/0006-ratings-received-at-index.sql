-- 0006: Index ratings(user_id, received_at) for the incremental pull.
-- GET /v1/ratings filters on received_at when a since watermark is present,
-- but the only ratings index is the (user_id, game_id) primary key, so the
-- planner walks every row the user owns (up to the 100,000-row cap) and
-- checks received_at from the table row. This index lets it seek straight
-- to the rows received since the watermark. Behavior is unchanged and no
-- rows are touched.

CREATE INDEX IF NOT EXISTS ratings_by_user_received ON ratings(user_id, received_at);
