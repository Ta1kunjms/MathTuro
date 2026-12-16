-- ============================================================================
-- Migration: Students can see module cover images
-- Project: MathTuro LMS (Production: ynkzcybctsstpqxdoweq)
-- Date: 2026-12-16. Safe to re-run. Replaces one function; no data changes.
-- Requires: migration_private_storage.sql.
--
-- Covers are in the private learning-materials bucket. This adds them to the
-- files a student may open, under the same rule as the module's PDF.
-- ============================================================================

BEGIN;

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

COMMIT;

-- Check: should be true.
SELECT pg_get_functiondef('public.can_open_learning_material(text)'::regprocedure) ~ 'cover_image_url' AS covers_allowed;
