-- Editing a student list must not change exams that already happened.
-- 1. An attempt keeps the group (list name) the student had when they joined, as it keeps their name and ID.
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS group_name TEXT;
UPDATE attempts a SET group_name = l.name
  FROM list_students s JOIN student_lists l ON l.id = s.list_id
  WHERE s.id = a.list_student_id AND a.group_name IS NULL;
-- 2. Removing a student from a list hides them (removed_at) instead of deleting the row, so attempts
--    of exams still open keep pointing at a student.
ALTER TABLE list_students ADD COLUMN IF NOT EXISTS removed_at BIGINT;
-- 3. When an exam ends, its students (absent ones included) are saved as they were, and its results and
--    monitor read that copy from then on. Reopening or resetting the exam drops the copy.
CREATE TABLE IF NOT EXISTS exam_roster (
  exam_id         BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  list_student_id BIGINT NOT NULL,
  name            TEXT NOT NULL,
  code            TEXT,
  group_name      TEXT NOT NULL,
  list_id         BIGINT NOT NULL,
  position        INTEGER NOT NULL,
  PRIMARY KEY (exam_id, list_student_id)
);
-- exams that have already ended: their lists haven't been edited yet, so the lists as they are now
INSERT INTO exam_roster (exam_id, list_student_id, name, code, group_name, list_id, position)
SELECT x.exam_id, s.id, s.name, s.student_code, l.name, s.list_id, s.position
FROM exam_lists x JOIN exams e ON e.id = x.exam_id AND e.state = 'ended'
JOIN student_lists l ON l.id = x.list_id JOIN list_students s ON s.list_id = l.id
ON CONFLICT DO NOTHING;
