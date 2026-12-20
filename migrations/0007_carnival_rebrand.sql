-- Carnival rebrand: fresh instances seeded the old default instance name.
-- Only the untouched default is renamed; owner-chosen names are preserved.
UPDATE instance_settings SET value = 'Carnival' WHERE key = 'instance_name' AND value = 'Agent Hub';
