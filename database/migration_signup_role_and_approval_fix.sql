-- ============================================================================
-- Migration: Sign-up role and approval enforcement
-- Project: MathTuro LMS (Production: ynkzcybctsstpqxdoweq)
-- Date: 2026-12-16. Safe to re-run. Changes functions only, no account rows.
--
-- 1. handle_new_user: every sign-up becomes a pending, inactive student. The
--    role sent by the browser is ignored. Teachers are created by an admin
--    through provision-user; admins are promoted in the SQL Editor.
-- 2. prevent_protected_user_changes: recognises the service role, so
--    provision-user can approve the accounts it creates.
-- 3. Student access checks: only active, approved, non-archived accounts can
--    open or submit tests and quizzes.
-- ============================================================================

BEGIN;

-- 1. Sign-up ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_first_name text := NULLIF(NEW.raw_user_meta_data ->> 'first_name', '');
  v_last_name text := NULLIF(NEW.raw_user_meta_data ->> 'last_name', '');
  v_full_name text := NULLIF(NEW.raw_user_meta_data ->> 'full_name', '');
  v_uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
  v_grade_level_id uuid := NULL;
  v_section_id uuid := NULL;
BEGIN
  IF (NEW.raw_user_meta_data ->> 'grade_level_id') ~* v_uuid_pattern THEN
    SELECT id INTO v_grade_level_id FROM public.grade_levels WHERE id = (NEW.raw_user_meta_data ->> 'grade_level_id')::uuid;
  END IF;

  IF (NEW.raw_user_meta_data ->> 'section_id') ~* v_uuid_pattern THEN
    SELECT id INTO v_section_id FROM public.sections WHERE id = (NEW.raw_user_meta_data ->> 'section_id')::uuid;
  END IF;

  -- Never read role, is_active or approval_status from raw_user_meta_data:
  -- the person signing up controls it.
  INSERT INTO public.users (
    id, email, full_name, first_name, last_name, role,
    is_active, approval_status, grade_level_id, section_id,
    grade_level_text, section_text, lrn, school_year, gender,
    created_at, updated_at
  )
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(v_full_name, NULLIF(concat_ws(' ', v_first_name, v_last_name), ''), split_part(NEW.email, '@', 1)),
    v_first_name,
    v_last_name,
    'student',
    false,
    'pending',
    v_grade_level_id,
    v_section_id,
    NULLIF(NEW.raw_user_meta_data ->> 'grade_level_text', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'section_text', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'lrn', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'school_year', ''),
    NULLIF(NEW.raw_user_meta_data ->> 'gender', ''),
    COALESCE(NEW.created_at, now()),
    now()
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Fallback: minimal pending profile, so Auth never returns a 500.
  INSERT INTO public.users (id, email, full_name, role, is_active, approval_status, created_at, updated_at)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(split_part(NEW.email, '@', 1), 'User'),
    'student',
    false,
    'pending',
    now(),
    now()
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- 2. Protected fields ----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_protected_user_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- SQL Editor, service role (provision-user, QA runner) and admins.
  IF session_user IN ('postgres', 'service_role')
     OR COALESCE(auth.role(), '') = 'service_role'
     OR public.is_current_user_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Teachers may change a student's approval only.
    IF public.is_current_user_teacher_or_admin() AND OLD.role = 'student' AND NEW.role = 'student' THEN
      IF NEW.email IS DISTINCT FROM OLD.email
         OR NEW.lrn IS DISTINCT FROM OLD.lrn
         OR NEW.school_year IS DISTINCT FROM OLD.school_year
         OR NEW.gender IS DISTINCT FROM OLD.gender
         OR NEW.first_name IS DISTINCT FROM OLD.first_name
         OR NEW.last_name IS DISTINCT FROM OLD.last_name
         OR NEW.full_name IS DISTINCT FROM OLD.full_name
         OR NEW.grade_level_id IS DISTINCT FROM OLD.grade_level_id
         OR NEW.section_id IS DISTINCT FROM OLD.section_id
         OR NEW.grade_level_text IS DISTINCT FROM OLD.grade_level_text
         OR NEW.section_text IS DISTINCT FROM OLD.section_text
         OR NEW.is_archived IS DISTINCT FROM OLD.is_archived THEN
        RAISE EXCEPTION 'Teachers may only update student approval status, not demographic or archive fields'
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;

    IF NEW.role IS DISTINCT FROM OLD.role
       OR NEW.is_active IS DISTINCT FROM OLD.is_active
       OR NEW.is_archived IS DISTINCT FROM OLD.is_archived
       OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
       OR NEW.lrn IS DISTINCT FROM OLD.lrn
       OR NEW.school_year IS DISTINCT FROM OLD.school_year
       OR NEW.email IS DISTINCT FROM OLD.email
       OR NEW.full_name IS DISTINCT FROM OLD.full_name
       OR NEW.first_name IS DISTINCT FROM OLD.first_name
       OR NEW.last_name IS DISTINCT FROM OLD.last_name
       OR NEW.grade_level_id IS DISTINCT FROM OLD.grade_level_id
       OR NEW.section_id IS DISTINCT FROM OLD.section_id
       OR NEW.grade_level_text IS DISTINCT FROM OLD.grade_level_text
       OR NEW.section_text IS DISTINCT FROM OLD.section_text
       OR NEW.gender IS DISTINCT FROM OLD.gender THEN
      RAISE EXCEPTION 'Protected account fields may only be changed by an administrator'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_user_profile_fields ON public.users;
CREATE TRIGGER protect_user_profile_fields
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_protected_user_changes();

-- 3. Approval in the access checks -------------------------------------------
-- Same rule as the login page. Internal helper: not callable from the browser.
CREATE OR REPLACE FUNCTION public.is_account_approved(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = p_user_id
      AND u.is_active = true
      AND u.approval_status = 'approved'
      AND COALESCE(u.is_archived, false) = false
  );
$$;

REVOKE ALL ON FUNCTION public.is_account_approved(uuid) FROM PUBLIC, anon, authenticated;

-- Pre-tests, post-tests, module quizzes and presentations all pass through here.
CREATE OR REPLACE FUNCTION public.can_student_access_module(
    p_student_id uuid,
    p_module_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_target_order integer;
    v_preceding_module_id uuid;
BEGIN
    IF NOT public.is_account_approved(p_student_id) THEN
        RETURN false;
    END IF;

    SELECT order_index INTO v_target_order
    FROM public.modules
    WHERE id = p_module_id;

    IF v_target_order IS NULL THEN
        RETURN true;
    END IF;

    -- Immediately preceding published module by order_index
    SELECT id INTO v_preceding_module_id
    FROM public.modules
    WHERE status = 'published'
      AND order_index < v_target_order
    ORDER BY order_index DESC
    LIMIT 1;

    IF v_preceding_module_id IS NULL THEN
        RETURN true;
    END IF;

    RETURN public.has_student_passed_post_test(p_student_id, v_preceding_module_id);
END;
$$;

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
    IF NOT public.is_account_approved(p_student_id) THEN
        RETURN false;
    END IF;

    SELECT q.module_id, q.is_published, q.grade_level_id, q.section_id
    INTO v_quiz
    FROM public.quizzes q
    WHERE q.id = p_quiz_id;

    IF NOT FOUND OR NOT COALESCE(v_quiz.is_published, false) THEN
        RETURN false;
    END IF;

    -- No module: only the grade and section must match.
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

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Check: every column should be true.
SELECT
  pg_get_functiondef('public.handle_new_user()'::regprocedure) !~ '->>\s*''role''' AS signup_role_ignored,
  pg_get_functiondef('public.prevent_protected_user_changes()'::regprocedure) ~ 'auth\.role\(\)' AS service_role_recognised,
  pg_get_functiondef('public.can_student_access_module(uuid,uuid)'::regprocedure) ~ 'is_account_approved' AS approval_enforced,
  pg_get_functiondef('public.submit_and_grade_assessment(uuid,jsonb)'::regprocedure) ~ 'can_student_access_'
    AND pg_get_functiondef('public.submit_and_grade_regular_quiz(uuid,jsonb)'::regprocedure) ~ 'can_student_access_quiz' AS submissions_checked,
  NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname IN ('public', 'storage')
      AND (COALESCE(qual, '') || COALESCE(with_check, '')) ~ 'user_metadata'
  ) AS no_rules_trust_metadata;
