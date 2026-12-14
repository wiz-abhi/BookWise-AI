-- Old installations generated UUIDs; the frontend also supplies custom
-- string IDs. Convert in place, preserving every ID, message and index.
-- An incompatible external dependency must abort, not be cascaded away.
DO $migration$
DECLARE
  id_type text;
BEGIN
  SELECT format_type(atttypid, atttypmod) INTO id_type
  FROM pg_attribute
  WHERE attrelid = 'public.conversations'::regclass AND attname = 'id' AND NOT attisdropped;

  IF id_type = 'uuid' THEN
    ALTER TABLE public.conversations ALTER COLUMN id DROP DEFAULT;
    ALTER TABLE public.conversations ALTER COLUMN id TYPE varchar(255) USING id::text;
    ALTER TABLE public.conversations ALTER COLUMN id SET DEFAULT gen_random_uuid()::text;
  ELSIF id_type IS NULL OR id_type NOT IN ('text', 'character varying', 'character varying(255)') THEN
    RAISE EXCEPTION 'Unsupported conversations.id type: %', id_type;
  END IF;
END
$migration$;
