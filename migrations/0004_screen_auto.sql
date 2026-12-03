-- "auto" layout: show every started exam that is visible to students and on the scoreboard.
-- Screens that were registered but never set up switch to it.
UPDATE screens SET mode = 'auto' WHERE mode = 'blank' AND exam_ids = '[]';
