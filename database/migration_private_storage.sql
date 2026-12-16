-- ============================================================================
-- Migration: Private storage for learning materials and quiz screenshots
-- Project: MathTuro LMS (Production: ynkzcybctsstpqxdoweq)
-- Approved: 2026-12-16. Safe to re-run.
--
-- RUN ONLY AFTER the matching website code is deployed. The old pages use
-- public links, which stop working as soon as the buckets are private.
--
-- 1. Makes learning-materials and quiz-screenshots private.
-- 2. Replaces every old policy on those two buckets with one clear set:
--      learning-materials: teachers/admins manage; students open only files of
--        modules and presentations that are unlocked for them.
--      quiz-screenshots: students use their own folder; teachers/admins view.
-- 3. Lets admins manage lesson-plans files (needed by the Compress Files page).
-- If it finds a policy it cannot safely replace, it stops and changes nothing.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Remove old policies on the two buckets
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    p record;
    rule text;
BEGIN
    FOR p IN
        SELECT policyname, cmd, qual, with_check
        FROM pg_policies
        WHERE schemaname = 'storage' AND tablename = 'objects'
    LOOP
        rule := COALESCE(p.qual, '') || ' ' || COALESCE(p.with_check, '');

        IF rule NOT LIKE '%bucket_id%' THEN
            RAISE EXCEPTION 'STOPPED, nothing was changed. Policy "%" (%) applies to every bucket. Send this message to the developer.', p.policyname, p.cmd;
        END IF;

        IF rule LIKE '%learning-materials%' OR rule LIKE '%quiz-screenshots%' THEN
            IF rule LIKE '%lesson-plans%' OR rule LIKE '%avatars%' THEN
                RAISE EXCEPTION 'STOPPED, nothing was changed. Policy "%" (%) also covers another bucket. Send this message to the developer.', p.policyname, p.cmd;
            END IF;
            EXECUTE format('DROP POLICY %I ON storage.objects', p.policyname);
        END IF;
    END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Which learning material may the current user open?
--    SECURITY INVOKER on purpose: the modules and presentations rows are read
--    with the user's own rights, so their existing rules still decide.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.can_open_learning_material(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
    SELECT public.is_current_user_teacher_or_admin()
        OR EXISTS (
            SELECT 1 FROM public.presentations p
            WHERE p.file_path = p_name
              AND p.is_published
        )
        OR EXISTS (
            SELECT 1 FROM public.modules m
            WHERE m.status = 'published'
              AND (
                  right(m.pdf_url, length(p_name) + 1) = '/' || p_name
                  OR m.pdf_url = p_name
                  OR right(m.cover_image_url, length(p_name) + 1) = '/' || p_name
                  OR EXISTS (
                      SELECT 1 FROM unnest(m.image_urls) AS img
                      WHERE right(img, length(p_name) + 1) = '/' || p_name OR img = p_name
                  )
              )
              AND public.can_student_access_module(auth.uid(), m.id)
        );
$$;

REVOKE ALL ON FUNCTION public.can_open_learning_material(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_open_learning_material(text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. New policies
-- ----------------------------------------------------------------------------
CREATE POLICY learning_materials_read ON storage.objects
    FOR SELECT TO authenticated
    USING (bucket_id = 'learning-materials' AND public.can_open_learning_material(name));

CREATE POLICY learning_materials_insert ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'learning-materials' AND public.is_current_user_teacher_or_admin());

CREATE POLICY learning_materials_delete ON storage.objects
    FOR DELETE TO authenticated
    USING (bucket_id = 'learning-materials' AND public.is_current_user_teacher_or_admin());

CREATE POLICY quiz_screenshots_read ON storage.objects
    FOR SELECT TO authenticated
    USING (bucket_id = 'quiz-screenshots'
           AND ((storage.foldername(name))[1] = auth.uid()::text
                OR public.is_current_user_teacher_or_admin()));

CREATE POLICY quiz_screenshots_insert ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'quiz-screenshots'
                AND (storage.foldername(name))[1] = auth.uid()::text);

CREATE POLICY quiz_screenshots_delete ON storage.objects
    FOR DELETE TO authenticated
    USING (bucket_id = 'quiz-screenshots'
           AND (storage.foldername(name))[1] = auth.uid()::text);

DROP POLICY IF EXISTS lesson_plans_admin_manage ON storage.objects;
CREATE POLICY lesson_plans_admin_manage ON storage.objects
    FOR ALL TO authenticated
    USING (bucket_id = 'lesson-plans' AND public.is_current_user_admin())
    WITH CHECK (bucket_id = 'lesson-plans' AND public.is_current_user_admin());

-- ----------------------------------------------------------------------------
-- 4. Make the buckets private
-- ----------------------------------------------------------------------------
UPDATE storage.buckets
SET public = false
WHERE id IN ('learning-materials', 'quiz-screenshots');

COMMIT;
