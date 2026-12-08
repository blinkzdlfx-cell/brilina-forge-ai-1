-- Private account-backed Markdown memory documents.
-- Each memory is stored as an individual .md object under <auth.uid>/<uuid>.md.
-- The service-role API verifies the Supabase JWT before accessing this bucket.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'brilina-memory',
  'brilina-memory',
  false,
  32768,
  ARRAY['text/markdown', 'text/plain']
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 32768,
    allowed_mime_types = ARRAY['text/markdown', 'text/plain'];

DROP POLICY IF EXISTS "memory_select_own" ON storage.objects;
CREATE POLICY "memory_select_own"
ON storage.objects FOR SELECT TO authenticated
USING (
  bucket_id = 'brilina-memory'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "memory_insert_own" ON storage.objects;
CREATE POLICY "memory_insert_own"
ON storage.objects FOR INSERT TO authenticated
WITH CHECK (
  bucket_id = 'brilina-memory'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "memory_update_own" ON storage.objects;
CREATE POLICY "memory_update_own"
ON storage.objects FOR UPDATE TO authenticated
USING (
  bucket_id = 'brilina-memory'
  AND (storage.foldername(name))[1] = auth.uid()::text
)
WITH CHECK (
  bucket_id = 'brilina-memory'
  AND (storage.foldername(name))[1] = auth.uid()::text
);

DROP POLICY IF EXISTS "memory_delete_own" ON storage.objects;
CREATE POLICY "memory_delete_own"
ON storage.objects FOR DELETE TO authenticated
USING (
  bucket_id = 'brilina-memory'
  AND (storage.foldername(name))[1] = auth.uid()::text
);
