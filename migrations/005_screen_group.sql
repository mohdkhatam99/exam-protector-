-- A scoreboard screen can show one group only (by group name, like the overview's group picker),
-- and can give each group its own column per exam. NULL group = all groups.
ALTER TABLE screens ADD COLUMN IF NOT EXISTS group_name TEXT;
ALTER TABLE screens ADD COLUMN IF NOT EXISTS split_by TEXT NOT NULL DEFAULT 'exam'; -- exam | group
