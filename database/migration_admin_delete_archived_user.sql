-- ============================================================================
-- Migration: Permanently delete an archived user
-- Project: MathTuro LMS (Production: ynkzcybctsstpqxdoweq)
-- Approved: 2026-12-16. Safe to re-run. Running this deletes nothing by itself.
-- Requires: migration_signup_role_and_approval_fix.sql (is_account_approved).
--
-- admin_delete_archived_user(user id, typed email):
--   - caller must be an active, approved, non-archived admin, not the target
--   - the target must already be archived and the typed email must match
--   - modules, quizzes, videos, presentations and tests move to the caller
--   - the profile, Auth account and the user's own records are deleted
--   - returns the stored files the admin page should remove afterwards
-- The old admin_delete_user stays revoked: it deletes a teacher's modules.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_delete_archived_user(
    p_user_id uuid,
    p_confirm_email text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_admin uuid := auth.uid();
    v_target record;
    v_ref record;
    v_rows bigint;
    v_moved jsonb := '{}'::jsonb;
    v_screenshots jsonb;
    v_lesson_plans jsonb;
BEGIN
    IF v_admin IS NULL
       OR NOT public.is_current_user_admin()
       OR NOT public.is_account_approved(v_admin) THEN
        RAISE EXCEPTION 'Only admins can delete users' USING ERRCODE = '42501';
    END IF;

    IF p_user_id = v_admin THEN
        RAISE EXCEPTION 'You cannot delete your own account' USING ERRCODE = '42501';
    END IF;

    SELECT u.id, u.email, u.role, u.is_archived INTO v_target
    FROM public.users u
    WHERE u.id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'User not found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT COALESCE(v_target.is_archived, false) THEN
        RAISE EXCEPTION 'Archive this user before deleting them' USING ERRCODE = 'P0001';
    END IF;
    IF lower(btrim(COALESCE(p_confirm_email, ''))) <> lower(btrim(v_target.email)) THEN
        RAISE EXCEPTION 'The email does not match this user' USING ERRCODE = 'P0001';
    END IF;

    -- Files in the user's own folders. The admin page deletes them through the
    -- Storage API; module files stay because the modules stay.
    SELECT COALESCE(jsonb_agg(o.name), '[]'::jsonb) INTO v_screenshots
    FROM storage.objects o
    WHERE o.bucket_id = 'quiz-screenshots' AND split_part(o.name, '/', 1) = p_user_id::text;

    SELECT COALESCE(jsonb_agg(o.name), '[]'::jsonb) INTO v_lesson_plans
    FROM storage.objects o
    WHERE o.bucket_id = 'lesson-plans' AND split_part(o.name, '/', 1) = p_user_id::text
      AND NOT EXISTS (
          SELECT 1 FROM public.lesson_plan_files f
          WHERE f.file_path = o.name AND f.user_id <> p_user_id
      );

    -- Teaching content moves to the admin, so students lose nothing.
    FOR v_ref IN
        SELECT c.table_name, c.column_name
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public'
          AND c.data_type = 'uuid'
          AND (c.table_name, c.column_name) IN (
              ('modules', 'teacher_id'), ('modules', 'created_by'),
              ('quizzes', 'teacher_id'), ('quizzes', 'created_by'),
              ('videos', 'teacher_id'), ('videos', 'created_by'),
              ('tutorial_videos', 'created_by'),
              ('presentations', 'uploaded_by'),
              ('module_assessments', 'created_by')
          )
    LOOP
        EXECUTE format('UPDATE public.%I SET %I = $1 WHERE %I = $2',
                       v_ref.table_name, v_ref.column_name, v_ref.column_name)
        USING v_admin, p_user_id;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows > 0 THEN
            v_moved := v_moved || jsonb_build_object(v_ref.table_name || '.' || v_ref.column_name, v_rows);
        END IF;
    END LOOP;

    -- "Reviewed by" style links would block the delete: clear them, keep the rows.
    FOR v_ref IN
        SELECT con.conrelid::regclass AS tbl, a.attname
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class cl ON cl.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = cl.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f'
          AND n.nspname = 'public'
          AND con.confrelid IN ('public.users'::regclass, 'auth.users'::regclass)
          AND con.confdeltype IN ('a', 'r')
          AND array_length(con.conkey, 1) = 1
          AND NOT a.attnotnull
    LOOP
        EXECUTE format('UPDATE %s SET %I = NULL WHERE %I = $1', v_ref.tbl, v_ref.attname, v_ref.attname)
        USING p_user_id;
    END LOOP;

    IF to_regclass('public.lesson_plans') IS NOT NULL THEN
        EXECUTE 'DELETE FROM public.lesson_plans WHERE teacher_id = $1' USING p_user_id;
    END IF;

    -- Scores, attempts, progress, EXP and lesson plan rows go with the profile.
    DELETE FROM public.users WHERE id = p_user_id;
    DELETE FROM auth.users WHERE id = p_user_id;

    INSERT INTO public.activity_log (user_id, action, entity_type, entity_id, details)
    VALUES (v_admin, 'delete_user_permanently', 'user', p_user_id,
            jsonb_build_object('role', v_target.role, 'moved_to_admin', v_moved));

    RETURN jsonb_build_object(
        'deleted', true,
        'role', v_target.role,
        'moved', v_moved,
        'files', jsonb_build_object('quiz-screenshots', v_screenshots, 'lesson-plans', v_lesson_plans)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_delete_archived_user(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_archived_user(uuid, text) TO authenticated;

-- Admins may remove a deleted student's screenshots.
DROP POLICY IF EXISTS quiz_screenshots_admin_delete ON storage.objects;
CREATE POLICY quiz_screenshots_admin_delete ON storage.objects
    FOR DELETE TO authenticated
    USING (bucket_id = 'quiz-screenshots' AND public.is_current_user_admin());

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Check: all three columns should be true.
SELECT
  to_regprocedure('public.admin_delete_archived_user(uuid,text)') IS NOT NULL AS function_installed,
  NOT has_function_privilege('anon', 'public.admin_delete_archived_user(uuid,text)', 'EXECUTE') AS visitors_blocked,
  EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND policyname = 'quiz_screenshots_admin_delete') AS screenshot_rule_added;
