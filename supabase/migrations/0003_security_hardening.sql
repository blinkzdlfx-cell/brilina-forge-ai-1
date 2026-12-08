-- Brilina Forge AI: harden internal database functions after initial schema setup.
-- Trigger functions continue to run from their attached triggers; they should
-- not be callable as public PostgREST RPC endpoints.
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;

-- Pin the vector search function's lookup path to prevent search_path hijacking.
ALTER FUNCTION public.match_knowledge_chunks(vector, integer, double precision, uuid)
  SET search_path = public, pg_temp;

-- Vector search remains available to signed-in users and the trusted backend.
-- RLS on knowledge_chunks still limits rows to the authenticated user's data.
REVOKE ALL ON FUNCTION public.match_knowledge_chunks(vector, integer, double precision, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.match_knowledge_chunks(vector, integer, double precision, uuid)
  TO authenticated, service_role;
