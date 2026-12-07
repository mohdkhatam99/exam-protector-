-- New screens split each exam into its own groups by default (one column per exam and group).
ALTER TABLE screens ALTER COLUMN split_by SET DEFAULT 'group';
