-- Account roles: "admin" can do everything; "examiner" can only watch exams (overview, live monitor,
-- results) and lock / unlock / give extra time. An examiner can be tied to groups (student lists):
-- then they see only those groups' students. An examiner with no groups sees every group.
ALTER TABLE admins ADD COLUMN role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'examiner'));

CREATE TABLE admin_groups (
  admin_id BIGINT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  list_id  BIGINT NOT NULL REFERENCES student_lists(id) ON DELETE CASCADE,
  PRIMARY KEY (admin_id, list_id)
);
