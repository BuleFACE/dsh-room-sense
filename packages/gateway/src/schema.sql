-- 网关状态库（独立 schema，不动平台既有表）
CREATE SCHEMA IF NOT EXISTS matrix_gw;

-- 幂等：Matrix 会重投，event_id 只处理一次
CREATE TABLE IF NOT EXISTS matrix_gw.processed_events (
  event_id      text PRIMARY KEY,
  room_id       text NOT NULL,
  sender_mxid   text NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now()
);

-- 会话映射：Matrix 场景 → DSH sessionId
CREATE TABLE IF NOT EXISTS matrix_gw.session_map (
  map_key       text PRIMARY KEY,
  session_id    text NOT NULL UNIQUE,
  agent_id      text NOT NULL,
  room_id       text NOT NULL,
  thread_root   text NOT NULL,
  user_id       text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- 身份映射：MXID → DSH userId
CREATE TABLE IF NOT EXISTS matrix_gw.identity_map (
  mxid          text PRIMARY KEY,
  dsh_user_id   text NOT NULL,
  display_name  text,
  enabled       boolean NOT NULL DEFAULT true
);

-- C7 续传游标
CREATE TABLE IF NOT EXISTS matrix_gw.outbound_cursor (
  session_id    text PRIMARY KEY,
  cursor        bigint NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- 审计：谁在何时给哪个智能体下了什么任务
CREATE TABLE IF NOT EXISTS matrix_gw.audit_log (
  id            bigserial PRIMARY KEY,
  trace_id      text NOT NULL,
  matrix_event  text,
  session_id    text,
  agent_id      text NOT NULL,
  room_id       text NOT NULL,
  sender_mxid   text NOT NULL,
  action        text NOT NULL,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_at_idx ON matrix_gw.audit_log (at DESC);
CREATE INDEX IF NOT EXISTS audit_log_sender_idx ON matrix_gw.audit_log (sender_mxid, at DESC);
