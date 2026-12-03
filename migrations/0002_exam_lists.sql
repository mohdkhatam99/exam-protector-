-- An exam can now be linked to several student lists (e.g. one list per group of a grade).
CREATE TABLE exam_lists (
  exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  list_id INTEGER NOT NULL REFERENCES student_lists(id) ON DELETE CASCADE,
  PRIMARY KEY (exam_id, list_id)
);
CREATE INDEX exam_lists_list ON exam_lists(list_id);

-- carry over the single list each exam had before
INSERT INTO exam_lists (exam_id, list_id) SELECT id, list_id FROM exams WHERE list_id IS NOT NULL;
-- exams.list_id is no longer used
