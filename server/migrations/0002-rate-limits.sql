-- Rate-limit counters live in D1.
-- bucket identifies the counter and its fixed window, e.g.:
--   ch:<ip>            challenge requests per IP per hour
--   ch-user:<key>      challenge requests per username per hour
--   vf:<ip>            verify attempts per IP per hour
--   vff:<ip>           verify outbound-fetch budget per IP per hour
--   sip:<ip>           signed requests per IP per hour (pre-auth gate)
--   rip:<ip>           signed read-tier requests per IP per hour
--   r:<key>            read-tier reads per hour (key = 'ip:<ip>' or 'dev:<device id>')
--   ru:<key>           read-tier distinct usernames per hour (same key shape)
--   d:<device>         signed requests per device per hour
-- window_start is the epoch ms of the current fixed window start; the handler
-- resets the counter when the window rolls over.

CREATE TABLE rate_counters (
  bucket       TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket)
);

-- Membership tracking for "N distinct usernames per hour" limits: one row per
-- (ip, username, hour). Purged by the daily cron together with rate_counters.

CREATE TABLE rate_reads_seen (
  ip           TEXT NOT NULL,
  username_key TEXT NOT NULL,
  hour_start   INTEGER NOT NULL,
  PRIMARY KEY (ip, username_key, hour_start)
);