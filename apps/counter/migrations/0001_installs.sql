-- One row per deployment that sends its count: its random ID, the release it
-- last said it runs, and when it was first and last heard from (milliseconds).
CREATE TABLE installs (
  id TEXT PRIMARY KEY NOT NULL,
  version TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE INDEX installs_last_seen ON installs (last_seen);
