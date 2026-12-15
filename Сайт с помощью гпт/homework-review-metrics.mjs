const dayMs = 86_400_000;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function parseUtc(value) {
  if (typeof value !== "string" || !utcTimestamp.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return date;
}

function parseId(value) {
  if (value === undefined) return null;
  return typeof value === "string" && /^[1-9]\d{0,9}$/.test(value) && Number(value) <= 2147483647
    ? Number(value)
    : NaN;
}

export function parseReviewMetricsFilters({ start, end, teacherId, courseId }) {
  const from = parseUtc(start);
  const to = parseUtc(end);
  const teacher = parseId(teacherId);
  const course = parseId(courseId);
  if (!from || !to || to <= from || to - from > 90 * dayMs || Number.isNaN(teacher) || Number.isNaN(course)) {
    return null;
  }
  return { start: from.toISOString(), end: to.toISOString(), teacherId: teacher, courseId: course };
}

// Each source has one row per attempt. Teacher reviews lock the attempt and reject
// a second review of a checked row. Only its saved teacher, grade and timestamp
// together establish a completed review.
export const reviewMetricsSql = `
  WITH attempts AS (
    SELECT hs.assignment_id, NULL::integer AS enrollment_id, NULL::integer AS teacher_id,
      'original' AS kind, hs.status, hs.submitted_at, hs.checked_at, hs.checked_by_teacher_id, hs.score
    FROM homework_submissions hs
    WHERE hs.submitted_at >= $1 AND hs.submitted_at < $2

    UNION ALL

    SELECT hc.assignment_id, hc.enrollment_id, hc.teacher_id,
      CASE hc.attempt_number WHEN 1 THEN 'correction1' ELSE 'correction2' END,
      hc.status, hc.submitted_at, hc.checked_at, hc.checked_by_teacher_id, hc.score
    FROM homework_corrections hc
    WHERE hc.status IN ('Submitted', 'Checked')
      AND ((hc.submitted_at >= $1 AND hc.submitted_at < $2)
        OR (hc.submitted_at IS NULL AND hc.checked_at >= $1 AND hc.checked_at < $2))

    UNION ALL

    SELECT hra.homework_assignment_id, hra.enrollment_id, hra.teacher_id, 'version2',
      hra.status, hra.submitted_at, hra.checked_at, hra.checked_by_teacher_id, hra.score
    FROM homework_review_assignments hra
    WHERE hra.status IN ('Submitted', 'Checked')
      AND ((hra.submitted_at >= $1 AND hra.submitted_at < $2)
        OR (hra.submitted_at IS NULL AND hra.checked_at >= $1 AND hra.checked_at < $2))
  ),
  scoped AS (
    SELECT a.*, owner.teacher_id AS attributed_teacher_id
    FROM attempts a
    JOIN homework_assignments ha ON ha.id = a.assignment_id AND ha.status <> 'Cancelled'
    JOIN homework_templates ht ON ht.id = ha.template_id
    JOIN courses c ON c.id = ht.course_id
    LEFT JOIN course_enrollments ce
      ON ce.id = COALESCE(a.enrollment_id, ha.enrollment_id)
      AND ce.course_id = c.id AND ce.student_id = ha.student_id
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN a.status = 'Checked' AND a.checked_at < $2 AND a.checked_at >= a.submitted_at
          AND a.score IS NOT NULL AND a.checked_by_teacher_id IS NOT NULL THEN a.checked_by_teacher_id
        ELSE COALESCE(a.teacher_id, ha.teacher_id, ce.teacher_id, c.teacher_id)
      END AS teacher_id
    ) owner
    WHERE ($3::integer IS NULL OR owner.teacher_id = $3)
      AND ($4::integer IS NULL OR c.id = $4)
      AND (
        $5::integer IS NULL OR (
          c.status = 'Active'
          AND COALESCE(ce.curator_id, c.curator_id) = $5
          AND (COALESCE(a.enrollment_id, ha.enrollment_id) IS NULL OR ce.status <> 'Cancelled')
          AND EXISTS (
            SELECT 1 FROM curator_teachers ct
            WHERE ct.curator_id = $5 AND ct.teacher_id = owner.teacher_id
          )
        )
      )
  ),
  classified AS (
    SELECT kind, attributed_teacher_id, submitted_at,
      CASE
        WHEN submitted_at IS NULL THEN 'unknown_submission'
        WHEN status = 'Submitted' AND checked_at IS NULL AND checked_by_teacher_id IS NULL
          AND score IS NULL THEN 'pending'
        WHEN status <> 'Checked' OR checked_at IS NULL OR checked_at < submitted_at
          OR checked_by_teacher_id IS NULL OR score IS NULL THEN 'incomplete'
        WHEN checked_at >= $2 THEN 'pending'
        ELSE 'completed'
      END AS observation,
      EXTRACT(EPOCH FROM (checked_at - submitted_at))::double precision AS review_seconds
    FROM scoped
  )
  SELECT GROUPING(attributed_teacher_id) = 0 AS "teacherGroup", kind,
    attributed_teacher_id AS "teacherId",
    COUNT(*) FILTER (WHERE observation = 'completed')::integer AS "completedCount",
    COUNT(*) FILTER (WHERE observation = 'pending')::integer AS "pendingCount",
    COUNT(*) FILTER (WHERE observation = 'incomplete')::integer AS "incompleteCount",
    COUNT(*) FILTER (WHERE observation = 'unknown_submission')::integer AS "unknownSubmissionCount",
    PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY review_seconds)
      FILTER (WHERE observation = 'completed') AS "medianSeconds",
    PERCENTILE_DISC(0.9) WITHIN GROUP (ORDER BY review_seconds)
      FILTER (WHERE observation = 'completed') AS "p90Seconds",
    EXTRACT(EPOCH FROM ($2::timestamptz - MIN(submitted_at) FILTER (WHERE observation = 'pending')))
      ::double precision AS "oldestPendingSeconds"
  FROM classified
  GROUP BY GROUPING SETS ((), (attributed_teacher_id), (kind))
  ORDER BY GROUPING(attributed_teacher_id) DESC, kind NULLS FIRST, attributed_teacher_id NULLS LAST
`;

export async function getHomeworkReviewMetrics(query, filters, curatorId) {
  const { start, end, teacherId, courseId } = filters;
  const { rows } = await query(reviewMetricsSql, [start, end, teacherId, courseId, curatorId]);
  const byTeacher = [];
  const byAttempt = [];
  let totals;
  for (const { teacherGroup, kind, teacherId: id, ...metrics } of rows) {
    if (teacherGroup) byTeacher.push({ teacherId: id, ...metrics });
    else if (kind) byAttempt.push({ kind, ...metrics });
    else totals = metrics;
  }
  return { source: "database", filters, totals, byTeacher, byAttempt };
}
