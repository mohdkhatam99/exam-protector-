-- Question bank: each student gets `question_count` random questions from the exam's questions.
-- NULL = every student gets all questions.
ALTER TABLE exams ADD COLUMN question_count INTEGER;
