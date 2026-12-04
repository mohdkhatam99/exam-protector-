-- Demo data: Grade 10 split into two group lists (10-A, 10-B), two exams (Physics + Math)
-- linked to both lists, and one scoreboard screen.
-- The admin account is NOT seeded here: it is created on first login from
-- ADMIN_USERNAME / ADMIN_PASSWORD (see README).
-- Safe to re-run: it wipes previous demo rows with the same ids first.

DELETE FROM answers WHERE attempt_id IN (SELECT id FROM attempts WHERE exam_id IN (9001, 9002));
DELETE FROM attempts WHERE exam_id IN (9001, 9002);
DELETE FROM events WHERE exam_id IN (9001, 9002);
DELETE FROM questions WHERE exam_id IN (9001, 9002);
DELETE FROM exam_lists WHERE exam_id IN (9001, 9002) OR list_id IN (9001, 9002);
DELETE FROM exams WHERE id IN (9001, 9002);
DELETE FROM list_students WHERE list_id IN (9001, 9002);
DELETE FROM student_lists WHERE id IN (9001, 9002);
DELETE FROM screens WHERE name = 'Screen A';

INSERT INTO student_lists (id, name, created_at) VALUES
  (9001, 'Grade 10 - A', 1767225600000),
  (9002, 'Grade 10 - B', 1767225600001);
INSERT INTO list_students (list_id, name, student_code, position) VALUES
  (9001, 'Ali Hassan',     '2024001', 0),
  (9001, 'Sara Ahmed',     '2024002', 1),
  (9001, 'محمد خالد',      '2024003', 2),
  (9001, 'فاطمة علي',      '2024004', 3),
  (9001, 'Omar Yousef',    '2024005', 4),
  (9002, 'ليلى محمود',     '2024006', 0),
  (9002, 'Yusuf Ibrahim',  '2024007', 1),
  (9002, 'نور الهدى سالم', '2024008', 2),
  (9002, 'Hana Khalil',    '2024009', 3),
  (9002, 'أحمد عبد الله',  '2024010', 4);

-- Physics: bank of 8 questions, each student gets 5 at random. Math: everyone gets all 6.
INSERT INTO exams (id, title, duration_min, pin, enabled, board_visible, board_name_mode, question_count, created_at) VALUES
  (9001, 'Physics', 20, '111111', 1, 1, 'full',  5,    1767225600000),
  (9002, 'Math',    15, '222222', 1, 1, 'short', NULL, 1767225600001);
INSERT INTO exam_lists (exam_id, list_id) VALUES (9001, 9001), (9001, 9002), (9002, 9001), (9002, 9002);

INSERT INTO questions (exam_id, position, type, text, options, correct) VALUES
  (9001, 0, 'mcq', 'What is the SI unit of force?', '["Newton","Joule","Watt","Pascal"]', 0),
  (9001, 1, 'mcq', 'Which quantity is a vector?', '["Mass","Temperature","Velocity","Energy"]', 2),
  (9001, 2, 'tf',  'Light travels faster than sound.', '["True","False"]', 0),
  (9001, 3, 'mcq', 'The acceleration due to gravity on Earth is about…', '["1 m/s²","9.8 m/s²","20 m/s²","98 m/s²"]', 1),
  (9001, 4, 'tf',  'An object at rest has no forces acting on it.', '["True","False"]', 1),
  (9001, 5, 'mcq', 'ما وحدة قياس الطاقة؟', '["الجول","النيوتن","الواط","الأمبير"]', 0),
  (9001, 6, 'mcq', 'Which colour of visible light has the longest wavelength?', '["Blue","Green","Red","Violet"]', 2),
  (9001, 7, 'tf',  'الصوت ينتقل في الفراغ.', '["True","False"]', 1),
  (9002, 0, 'mcq', '7 × 8 = ?', '["54","56","58","64"]', 1),
  (9002, 1, 'mcq', 'What is √81?', '["7","8","9","10"]', 2),
  (9002, 2, 'tf',  'Every square is a rectangle.', '["True","False"]', 0),
  (9002, 3, 'mcq', 'Solve: 2x + 6 = 14', '["x = 2","x = 3","x = 4","x = 5","x = 10"]', 2),
  (9002, 4, 'tf',  'العدد 15 عدد أولي.', '["True","False"]', 1),
  (9002, 5, 'mcq', 'The sum of the angles in a triangle is…', '["90°","180°","270°","360°"]', 1);

INSERT INTO screens (name, mode, exam_ids, rotate_sec, created_at) VALUES ('Screen A', 'split', '[9001,9002]', 15, 1767225600000);

-- PostgreSQL: move the id counters past the fixed ids used above.
SELECT setval(pg_get_serial_sequence('student_lists', 'id'), (SELECT MAX(id) FROM student_lists));
SELECT setval(pg_get_serial_sequence('exams', 'id'), (SELECT MAX(id) FROM exams));
