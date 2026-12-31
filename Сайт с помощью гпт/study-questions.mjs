export async function listStudyQuestionCourses(db, chat, { lock = false } = {}) {
  if (chat?.chatType !== "StudentTeacher") return [];
  const { rows } = await db.query(
    `SELECT c.id AS "courseId", c.title,
            e.started_at AS "waitingSince", e.id AS "episodeId",
            answered.closed_at AS "lastAnsweredAt"
     FROM course_enrollments ce
     JOIN courses c ON c.id = ce.course_id AND c.status = 'Active'
     LEFT JOIN study_question_episodes e
       ON e.chat_id = $1 AND e.course_id = c.id AND e.student_id = ce.student_id
       AND e.teacher_id = $3 AND e.closed_at IS NULL
     LEFT JOIN LATERAL (
       SELECT MAX(prior.closed_at) AS closed_at
       FROM study_question_episodes prior
       WHERE prior.chat_id = $1 AND prior.course_id = c.id AND prior.student_id = ce.student_id
         AND prior.teacher_id = $3 AND prior.reply_message_id IS NOT NULL
     ) answered ON TRUE
     WHERE ce.student_id = $2 AND ce.status = 'Active' AND COALESCE(ce.teacher_id, c.teacher_id) = $3
     ORDER BY c.title, c.id
     ${lock ? "FOR SHARE OF ce, c" : ""}`,
    [chat.conversationId, chat.studentId, chat.teacherId],
  );
  return rows;
}

export async function recordStudyQuestion(db, chat, role, course, isQuestion, message) {
  if (!course) return;
  let episodeId = course.episodeId;
  if (role === "Student" && isQuestion && !episodeId) {
    const { rows: [episode] } = await db.query(
      `INSERT INTO study_question_episodes
         (chat_id, course_id, student_id, teacher_id, opening_message_id, started_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [chat.conversationId, course.courseId, chat.studentId, chat.teacherId, message.id, message.sent_at],
    );
    episodeId = episode.id;
  }
  if (!episodeId) return;
  if (role === "Teacher") {
    await db.query(
      `UPDATE study_question_episodes SET closed_at = $1, reply_message_id = $2
       WHERE id = $3 AND closed_at IS NULL`,
      [message.sent_at, message.id, episodeId],
    );
  }
  await db.query("UPDATE chat_messages SET study_question_episode_id = $1 WHERE id = $2", [episodeId, message.id]);
}
