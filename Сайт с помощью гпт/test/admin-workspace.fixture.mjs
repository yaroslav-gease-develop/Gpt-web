import assert from "node:assert/strict";

export const adminFixtureSizes = Object.freeze({ students: 500, parents: 500, teachers: 25, curators: 10, courses: 25, applications: 500, supportRequests: 500 });

export async function seedAdminWorkspace(client) {
  await client.query(`
    INSERT INTO teachers (first_name, last_name) SELECT 'Teacher', i FROM generate_series(1, 25) i;
    INSERT INTO curators (first_name, last_name) SELECT 'Curator', i FROM generate_series(1, 10) i;
    INSERT INTO students (first_name, last_name)
      SELECT 'Student', LPAD(i::text, 4, '0') FROM generate_series(1, 500) i ORDER BY i;
    INSERT INTO parents (first_name, last_name) SELECT 'Parent', i FROM generate_series(1, 500) i ORDER BY i;
    INSERT INTO student_parents (student_id, parent_id) SELECT id, id FROM students;
    INSERT INTO courses (slug, title, teacher_id, curator_id)
      SELECT 'course-' || i, 'Course ' || i, 1 + (i - 1) % 25, 1 + (i - 1) % 10 FROM generate_series(1, 25) i;
    INSERT INTO course_enrollments (course_id, student_id, status)
      SELECT c.id, s.id, CASE WHEN c.id = 25 THEN 'Cancelled' ELSE 'Active' END
      FROM students s CROSS JOIN courses c
      WHERE s.id % 5 = c.id % 5 AND s.id <> 500;
    INSERT INTO homework_templates (course_id, title)
      SELECT c.id, 'Exercise ' || i FROM courses c CROSS JOIN generate_series(1, 5) i;
    INSERT INTO homework_assignments (template_id, student_id, enrollment_id, status)
      SELECT ht.id, ce.student_id, ce.id,
        CASE WHEN ce.status = 'Cancelled' OR ht.title = 'Exercise 5' THEN 'Cancelled'
          WHEN ht.title = 'Exercise 1' THEN 'Submitted' ELSE 'Checked' END
      FROM homework_templates ht JOIN course_enrollments ce ON ce.course_id = ht.course_id;
    INSERT INTO homework_submissions (assignment_id, status, score)
      SELECT ha.id, 'Checked', CASE WHEN ht.title = 'Exercise 2' THEN 4 ELSE 8 END
      FROM homework_assignments ha JOIN homework_templates ht ON ht.id = ha.template_id
      WHERE ha.status IN ('Checked', 'Cancelled');
    INSERT INTO course_applications (student_name, phone, preferred_subject)
      SELECT 'Applicant ' || id, '000', 'Math' FROM students;
    INSERT INTO support_requests (student_id, topic, message_text)
      SELECT id, 'Support ' || id, repeat('Fixture ', 12) FROM students;
    ANALYZE;
  `);
}

export function assertEmptyAdminWorkspace(empty) {
  for (const key of ["applications", "supportRequests", "students", "parents", "courses", "teachers", "curators"]) {
    assert.deepEqual(empty[key], [], key);
  }
}

export function assertFullAdminWorkspace(full) {
  assert.equal(full.applications.length, 500);
  assert.equal(full.supportRequests.length, 500);
  assert.equal(full.teachers.length, 25);
  assert.equal(full.curators.length, 10);
  assert.deepEqual(full.teachers.map(({ teacherId }) => teacherId), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.equal(full.teachers[0].homeworkSubmitted, 400);
  assert.equal(full.teachers[0].homeworkChecked, 300);
  assert.equal(full.teachers[0].averageHomeworkScore, 7);
  assert.equal(full.teachers[24].homeworkSubmitted, 0);
  assert.equal(full.teachers[24].homeworkChecked, 0);
  assert.equal(full.teachers[24].averageHomeworkScore, 7.2);
  assert.deepEqual(full.students.map(({ studentId }) => studentId), Array.from({ length: 500 }, (_, i) => i + 1));
  assert.equal(full.parents.length, 500);
  assert.deepEqual(full.students[0].courses.map(({ courseId }) => courseId), [1, 6, 11, 16, 21]);
  assert.equal(full.students[0].homeworkTotal, 20);
  assert.equal(full.students[0].homeworkSubmitted, 20);
  assert.equal(full.students[0].homeworkChecked, 15);
  assert.equal(full.students[0].averageScore, 20 / 3);
  assert.deepEqual(full.students[4].courses.map(({ courseId }) => courseId), [5, 10, 15, 20]);
  assert.equal(full.students[4].homeworkTotal, 16);
  assert.equal(full.students.at(-1).homeworkTotal, 0);
  assert.equal(full.students.at(-1).averageScore, 0);
  assert.deepEqual(full.students[0].parents.map(({ parentId }) => parentId), [1]);
  assert.deepEqual(full.parents.find(({ parentId }) => parentId === 2).children.map(({ studentId }) => studentId), [2]);
}
