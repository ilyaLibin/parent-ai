-- Example seed for a session DB: scripts/sandbox-db.sh --seed scripts/seeds/example.sql
-- Fake data only. Timestamps are relative to now so "last 24h" queries find the messages.
INSERT INTO groups (id, name, updated_at, tracked) VALUES
  ('120363000000000001@g.us', 'Class 3B parents (example)', unixepoch() * 1000, 1);

INSERT INTO messages (id, group_id, sender_id, sender_name, content, message_type, timestamp) VALUES
  ('seed-1', '120363000000000001@g.us', '972500000001@s.whatsapp.net', 'Teacher', 'Tomorrow: bring a hat and water for the trip', 'text', (unixepoch() - 3600) * 1000),
  ('seed-2', '120363000000000001@g.us', '972500000002@s.whatsapp.net', 'Parent A', 'Thanks! What time is pickup?', 'text', (unixepoch() - 3000) * 1000),
  ('seed-3', '120363000000000001@g.us', '972500000001@s.whatsapp.net', 'Teacher', 'Pickup at 13:30 as usual', 'text', (unixepoch() - 2400) * 1000);

INSERT INTO knowledge (name, content, created_at, updated_at) VALUES
  ('example_note', 'Example knowledge entry from the seed.', unixepoch() * 1000, unixepoch() * 1000);

INSERT INTO cron_jobs (name, schedule, endpoint, method, enabled, prompt, created_at, updated_at) VALUES
  ('Example daily summary', '0 20 * * *', '/agent/run', 'POST', 0, 'Summarize today''s messages in {{today}}.', unixepoch() * 1000, unixepoch() * 1000);
