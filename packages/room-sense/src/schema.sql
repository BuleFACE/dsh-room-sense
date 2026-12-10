CREATE SCHEMA IF NOT EXISTS sense;
CREATE TABLE IF NOT EXISTS sense.matrix_transaction (
  org text NOT NULL, registration text NOT NULL, txn text NOT NULL, hash text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(org,registration,txn)
);
CREATE TABLE IF NOT EXISTS sense.quarantine (
  org text NOT NULL, reason text NOT NULL, digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(org,reason,digest)
);
CREATE TABLE IF NOT EXISTS sense.room_event (
  org text NOT NULL, room text NOT NULL, id text NOT NULL,
  stream_order bigint GENERATED ALWAYS AS IDENTITY,
  sender text NOT NULL, kind text NOT NULL, origin_ts bigint, channel text NOT NULL,
  level text NOT NULL CHECK(level IN ('c1','c2','c3')), decrypted boolean NOT NULL,
  thread_root text, reply_to text, replaces text, content jsonb, attachments jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1, removed boolean NOT NULL DEFAULT false,
  PRIMARY KEY(org,room,id)
);
CREATE INDEX IF NOT EXISTS timeline_order ON sense.room_event(org,room,stream_order);
CREATE TABLE IF NOT EXISTS sense.room_fact (
  org text NOT NULL, room text NOT NULL, thread text NOT NULL, topic text NOT NULL,
  valid_from text NOT NULL, valid_to text, recorded_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz, PRIMARY KEY(org,room,thread,topic,valid_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS current_decision ON sense.room_fact(org,room,thread,topic)
  WHERE valid_to IS NULL;
CREATE TABLE IF NOT EXISTS sense.tombstone (
  org text NOT NULL, room text NOT NULL, id text NOT NULL, PRIMARY KEY(org,room,id)
);
CREATE TABLE IF NOT EXISTS sense.event_outbox (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, msg_id text UNIQUE NOT NULL,
  subject text NOT NULL, payload jsonb NOT NULL, attempts int NOT NULL DEFAULT 0,
  next_at timestamptz DEFAULT now(), published_at timestamptz, dead boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS pending_events ON sense.event_outbox(next_at) WHERE published_at IS NULL AND NOT dead;
-- No synthetic fresh deadline for references published before this migration.
ALTER TABLE sense.event_outbox ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE sense.event_outbox ALTER COLUMN created_at SET DEFAULT clock_timestamp();
CREATE TABLE IF NOT EXISTS sense.consume_receipt (
  msg_id text PRIMARY KEY, org text NOT NULL, outcome text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS sense.event_route (
  org text NOT NULL, room text NOT NULL, id text NOT NULL, revision int NOT NULL,
  agent text NOT NULL, trigger_key text NOT NULL UNIQUE, decision text NOT NULL,
  msg_id text NOT NULL REFERENCES sense.consume_receipt(msg_id), deadline timestamptz,
  PRIMARY KEY(org,room,id,revision,agent)
);
CREATE TABLE IF NOT EXISTS sense.attention_log (
  org text NOT NULL, room text NOT NULL, id text NOT NULL, revision integer NOT NULL,
  agent text NOT NULL, score real NOT NULL, reason text NOT NULL,
  PRIMARY KEY(org,room,id,revision,agent)
);
CREATE TABLE IF NOT EXISTS sense.session_map (
  scope text PRIMARY KEY, session_id text UNIQUE NOT NULL, generation int NOT NULL DEFAULT 0,
  cursor text, degraded boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS sense.agent_run (
  org text NOT NULL, trigger_key text NOT NULL, agent text NOT NULL, request_hash text NOT NULL,
  request_id text UNIQUE NOT NULL, session_id text NOT NULL, generation int NOT NULL,
  scope text NOT NULL REFERENCES sense.session_map(scope),
  run_id text, status text NOT NULL, partial text NOT NULL DEFAULT '',
  cancelled boolean NOT NULL DEFAULT false,
  PRIMARY KEY(org,trigger_key,agent), UNIQUE(org,session_id,generation,run_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS active_session ON sense.agent_run(org,session_id)
  WHERE status IN ('submitting','unknown','running','frozen');
CREATE TABLE IF NOT EXISTS sense.outbound_delivery (
  request_id text PRIMARY KEY REFERENCES sense.agent_run(request_id),
  txn_id text UNIQUE NOT NULL, body text NOT NULL, status text NOT NULL DEFAULT 'held'
);
CREATE TABLE IF NOT EXISTS sense.speak_lease (
  org text NOT NULL, room text NOT NULL, agent text NOT NULL, version bigint NOT NULL,
  expires_at timestamptz NOT NULL, claim_id text, proactive boolean NOT NULL, PRIMARY KEY(org,room)
);
CREATE TABLE IF NOT EXISTS sense.speech (
  org text NOT NULL, room text NOT NULL, agent text NOT NULL, event text NOT NULL,
  proactive boolean NOT NULL, sent_at timestamptz DEFAULT now(), PRIMARY KEY(org,room,event)
);
CREATE TABLE IF NOT EXISTS sense.task_card (
  org text NOT NULL, room text NOT NULL, id text NOT NULL, agent text NOT NULL,
  title text NOT NULL, refs jsonb NOT NULL, status text NOT NULL DEFAULT 'pending',
  claim_event text, progress jsonb NOT NULL DEFAULT '[]', evidence text, cancel_reason text,
  PRIMARY KEY(org,room,id)
);
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS started_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS turns integer NOT NULL DEFAULT 0;
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS tools integer NOT NULL DEFAULT 0;
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS stop_reason text;
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS stopped_at timestamptz;
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS remote_stop text;
ALTER TABLE sense.attention_log ADD COLUMN IF NOT EXISTS soft_score real CHECK(soft_score BETWEEN 0 AND 1);
ALTER TABLE sense.attention_log ADD COLUMN IF NOT EXISTS feedback boolean;
ALTER TABLE sense.room_fact ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'decision';
CREATE TABLE IF NOT EXISTS sense.rollup (
  org text NOT NULL,room text NOT NULL,thread text NOT NULL,
  seen bigint NOT NULL, cut bigint, PRIMARY KEY(org,room,thread)
);
CREATE TABLE IF NOT EXISTS sense.room_policy (
  org text NOT NULL, room text NOT NULL, threshold real NOT NULL CHECK(threshold BETWEEN 0 AND 1),
  quota integer NOT NULL CHECK(quota BETWEEN 0 AND 100), PRIMARY KEY(org,room)
);
CREATE TABLE IF NOT EXISTS sense.device_identity (
  org text NOT NULL, agent text NOT NULL, device text NOT NULL, shard integer NOT NULL,
  key_ref text NOT NULL, sync_ref text, version integer NOT NULL DEFAULT 0,
  PRIMARY KEY(org,agent,device)
);
CREATE TABLE IF NOT EXISTS sense.file_delivery (
  org text NOT NULL, txn text NOT NULL, digest text NOT NULL, mxc text NOT NULL,
  key_ref text, event_id text, PRIMARY KEY(org,txn)
);
CREATE TABLE IF NOT EXISTS sense.schema_revision (
  version int PRIMARY KEY, installed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sense.work (
  id text PRIMARY KEY, org text NOT NULL,room text NOT NULL,thread text,agent text NOT NULL,
  sender text NOT NULL,sources jsonb NOT NULL,proactive boolean NOT NULL,score real NOT NULL,
  deadline timestamptz NOT NULL, state text NOT NULL DEFAULT 'queued', reason text,
  request_id text UNIQUE, lease bigint, attempts integer NOT NULL DEFAULT 0,
  due timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
  last_event text, claim boolean NOT NULL DEFAULT false, auth_version text,
  action text NOT NULL DEFAULT 'text', file_ids jsonb NOT NULL DEFAULT '[]',
  owner text, locked_until timestamptz
);
ALTER TABLE sense.event_route ADD COLUMN IF NOT EXISTS work_id text REFERENCES sense.work(id);
CREATE INDEX IF NOT EXISTS due_work ON sense.work(org,due) WHERE state IN ('queued','reading','sending');
CREATE TABLE IF NOT EXISTS sense.sent_part (
  work_id text REFERENCES sense.work(id), part integer, txn text UNIQUE NOT NULL,
  event_id text NOT NULL, PRIMARY KEY(work_id,part)
);
CREATE TABLE IF NOT EXISTS sense.room_attachment (
  org text NOT NULL,room text NOT NULL, event_id text NOT NULL, ordinal int NOT NULL,
  file_id text NOT NULL UNIQUE, revision int NOT NULL, name text NOT NULL, mxc text,
  digest text, expires_at timestamptz NOT NULL, withdrawn boolean NOT NULL DEFAULT false,
  PRIMARY KEY(org,room,event_id,ordinal)
);
CREATE TABLE IF NOT EXISTS sense.operation_log (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org text NOT NULL,room text NOT NULL,kind text NOT NULL,ref text NOT NULL,
  outcome text NOT NULL,at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE sense.task_card ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS pending_high integer;
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS followup boolean NOT NULL DEFAULT false;
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS context_ids jsonb NOT NULL DEFAULT '[]';
INSERT INTO sense.schema_revision(version) VALUES (1),(2) ON CONFLICT DO NOTHING;
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT (now()+interval '24 hours');
ALTER TABLE sense.agent_run ADD COLUMN IF NOT EXISTS tokens bigint NOT NULL DEFAULT 0;
ALTER TABLE sense.room_attachment ADD COLUMN IF NOT EXISTS encryption jsonb;
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS local_reply text;
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS degraded boolean NOT NULL DEFAULT false;
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS remote_quotes jsonb NOT NULL DEFAULT '[]';
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS context_versions jsonb NOT NULL DEFAULT '[]';
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS segment_delay int NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS sense.room_control (
 org text NOT NULL,room text NOT NULL,paused boolean NOT NULL DEFAULT false,
 daily_limit int NOT NULL DEFAULT 200000 CHECK(daily_limit>=0),
 typing_until timestamptz, PRIMARY KEY(org,room)
);
CREATE TABLE IF NOT EXISTS sense.room_usage(
 org text NOT NULL,room text NOT NULL,day date NOT NULL, tokens bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(org,room,day)
);
CREATE INDEX IF NOT EXISTS expiring_files ON sense.room_attachment(org,expires_at) WHERE mxc IS NOT NULL;
CREATE INDEX IF NOT EXISTS expiring_runs ON sense.agent_run(org,expires_at) WHERE NOT cancelled;
INSERT INTO sense.schema_revision(version) VALUES (3) ON CONFLICT DO NOTHING;
ALTER TABLE sense.room_event ADD COLUMN IF NOT EXISTS received_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE sense.room_event ADD COLUMN IF NOT EXISTS edit_source text;
CREATE INDEX IF NOT EXISTS last_message ON sense.room_event(org,room,received_at) WHERE NOT removed AND kind='m.room.message';
ALTER TABLE sense.room_control ADD COLUMN IF NOT EXISTS cutoff timestamptz;
CREATE OR REPLACE FUNCTION sense.fence_room() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.paused OR (TG_OP='UPDATE' AND OLD.paused) THEN NEW.cutoff=clock_timestamp(); END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER fence_room BEFORE INSERT OR UPDATE OF paused ON sense.room_control
 FOR EACH ROW EXECUTE FUNCTION sense.fence_room();
ALTER TABLE sense.work ADD COLUMN IF NOT EXISTS task_id text;
CREATE INDEX IF NOT EXISTS task_runs ON sense.work(org, room, agent, task_id);
CREATE TABLE IF NOT EXISTS sense.task_meter(
 org text NOT NULL, room text NOT NULL, agent text NOT NULL, task_id text NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),turns bigint NOT NULL DEFAULT 0,
 tools bigint NOT NULL DEFAULT 0,tokens bigint NOT NULL DEFAULT 0,blocked text,
 PRIMARY KEY(org,room,agent,task_id)
);
ALTER TABLE sense.room_control ADD COLUMN IF NOT EXISTS task_token_limit bigint CHECK(task_token_limit>0);
INSERT INTO sense.schema_revision(version) VALUES (4) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS sense.client_session (
  org text NOT NULL, agent text NOT NULL, origin text NOT NULL, device text NOT NULL,
  generation bigint NOT NULL DEFAULT 1, version bigint NOT NULL DEFAULT 0,
  key_ref text, sync_ref text, status text NOT NULL DEFAULT 'starting',
  last_sync timestamptz, PRIMARY KEY(org,agent)
);
CREATE TABLE IF NOT EXISTS sense.client_event (
  org text NOT NULL, room text NOT NULL, id text NOT NULL, digest text NOT NULL,
  PRIMARY KEY(org,room,id)
);
CREATE TABLE IF NOT EXISTS sense.client_visibility (
  org text NOT NULL, room text NOT NULL, id text NOT NULL, agent text NOT NULL,
  eligible boolean NOT NULL, PRIMARY KEY(org,room,id,agent)
);
CREATE TABLE IF NOT EXISTS sense.client_delivery (
  org text NOT NULL, txn text NOT NULL, agent text NOT NULL, device text NOT NULL,
  room text NOT NULL, digest text NOT NULL, event_id text, PRIMARY KEY(org,txn)
);
INSERT INTO sense.schema_revision(version) VALUES (5) ON CONFLICT DO NOTHING;
ALTER TABLE sense.client_visibility ADD COLUMN IF NOT EXISTS scope text;
CREATE TABLE IF NOT EXISTS sense.client_room (
 org text NOT NULL,agent text NOT NULL,room text NOT NULL,status text NOT NULL,
 inviter text,updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(org,agent,room)
);
CREATE TABLE IF NOT EXISTS sense.client_freeze (
 org text NOT NULL,agent text NOT NULL,room text NOT NULL,version bigint NOT NULL,reason text NOT NULL,
 PRIMARY KEY(org,agent,room)
);
INSERT INTO sense.schema_revision(version) VALUES (6) ON CONFLICT DO NOTHING;
ALTER TABLE sense.client_session ADD COLUMN IF NOT EXISTS errors integer NOT NULL DEFAULT 0;
ALTER TABLE sense.client_session ADD COLUMN IF NOT EXISTS gaps integer NOT NULL DEFAULT 0;
INSERT INTO sense.schema_revision(version) VALUES (7) ON CONFLICT DO NOTHING;
