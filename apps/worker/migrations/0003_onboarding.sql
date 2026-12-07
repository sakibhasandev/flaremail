-- Onboarding: a new deployment is set up in the browser, on its workers.dev
-- address, until setup_completed_at is set. A deployment that already has an
-- owner was set up by hand, before onboarding existed, so it counts as done.

INSERT OR IGNORE INTO settings (key, value)
SELECT 'setup_completed_at', CAST(CAST(strftime('%s', 'now') AS INTEGER) * 1000 AS TEXT)
WHERE EXISTS (SELECT 1 FROM users WHERE role = 'owner');
