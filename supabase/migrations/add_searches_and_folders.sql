-- Tables référencées par le code mais absentes de la base (404 en production) :
--   /rest/v1/searches        -> "Recherches ce mois" et "Top métiers" toujours vides
--   /rest/v1/prospect_folders -> dossiers du CRM inutilisables
-- Idempotent : rejouable sans risque.

-- ────────────────────────────────────────────────────────────────────────────
-- 1. searches : historique des recherches (alimente les KPI Analytics)
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS searches (
  id            uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  query_job     text,
  query_city    text,
  results_count integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS searches_user_date_idx ON searches (user_id, created_at DESC);

ALTER TABLE searches ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname='public' AND tablename='searches'
                   AND policyname='Users read own searches') THEN
    CREATE POLICY "Users read own searches" ON searches
      FOR SELECT USING (auth.uid() = user_id);
  END IF;
  -- L'insertion se fait côté serveur ; cette policy garde la compatibilité
  -- avec la version déployée qui insère avec le JWT de l'utilisateur.
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname='public' AND tablename='searches'
                   AND policyname='Users insert own searches') THEN
    CREATE POLICY "Users insert own searches" ON searches
      FOR INSERT WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

-- ────────────────────────────────────────────────────────────────────────────
-- 2. prospect_folders + prospects.folder_id
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS prospect_folders (
  id         uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name       text NOT NULL,
  color      text NOT NULL DEFAULT '#E5000A',
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS prospect_folders_user_idx ON prospect_folders (user_id, created_at);

ALTER TABLE prospect_folders ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname='public' AND tablename='prospect_folders'
                   AND policyname='Users manage own folders') THEN
    CREATE POLICY "Users manage own folders" ON prospect_folders
      FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

ALTER TABLE prospects
  ADD COLUMN IF NOT EXISTS folder_id uuid
    REFERENCES prospect_folders(id) ON DELETE SET NULL;

-- ────────────────────────────────────────────────────────────────────────────
-- 3. Index manquant : le CRM faisait un Seq Scan sur 11 000 lignes
-- ────────────────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS prospects_user_created_idx
  ON prospects (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS prospects_user_phone_idx
  ON prospects (user_id, phone);
