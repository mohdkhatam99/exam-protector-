-- A scoreboard screen can show one group only (by group name, like the overview's group picker).
-- NULL = all groups.
ALTER TABLE screens ADD COLUMN IF NOT EXISTS group_name TEXT;
