-- ============================================================================
-- Migration: Students can take published quizzes that have no module
-- Project: MathTuro LMS (Production: ynkzcybctsstpqxdoweq)
-- Approved: 2026-12-16. Safe to re-run.
--
-- Before: can_student_access_quiz returned false when quizzes.module_id was
-- empty, so students saw "Access Locked" on every stand-alone quiz.
-- After: a published stand-alone quiz is open to students in its grade level
-- and section (an empty grade or section means everyone). Quizzes linked to a
-- module keep the same pre-test / post-test locking as before.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.can_student_access_quiz(
    p_student_id uuid,
    p_quiz_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_quiz record;
BEGIN
    SELECT q.module_id, q.is_published, q.grade_level_id, q.section_id
    INTO v_quiz
    FROM public.quizzes q
    WHERE q.id = p_quiz_id;

    IF NOT FOUND OR NOT COALESCE(v_quiz.is_published, false) THEN
        RETURN false;
    END IF;

    -- No module: nothing to unlock first, only the grade/section must match.
    -- Same rule as the student Quizzes page.
    IF v_quiz.module_id IS NULL THEN
        RETURN EXISTS (
            SELECT 1
            FROM public.users u
            WHERE u.id = p_student_id
              AND (v_quiz.grade_level_id IS NULL OR u.grade_level_id IS NULL OR v_quiz.grade_level_id = u.grade_level_id)
              AND (v_quiz.section_id IS NULL OR u.section_id IS NULL OR v_quiz.section_id = u.section_id)
        );
    END IF;

    RETURN public.can_student_access_module(p_student_id, v_quiz.module_id)
       AND public.is_module_content_unlocked(p_student_id, v_quiz.module_id);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.can_student_access_quiz(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_student_access_quiz(uuid, uuid) TO authenticated;

COMMIT;
