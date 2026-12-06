export const schema = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, stream_epoch TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0, min_replay_seq INTEGER NOT NULL DEFAULT 0,
  dispatch_paused INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS workspace_changes (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), seq INTEGER NOT NULL, kind TEXT NOT NULL,
  object_id TEXT NOT NULL, scope_id TEXT, object_version TEXT, payload TEXT NOT NULL,
  PRIMARY KEY(workspace_id, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS commands (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), actor TEXT NOT NULL, id TEXT NOT NULL,
  digest TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(workspace_id, actor, id)
) STRICT;
CREATE TABLE IF NOT EXISTS extension_installations (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, package_digest TEXT NOT NULL,
  manifest TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, desired_enabled INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT,
  next_package_digest TEXT, next_manifest TEXT,
  PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS extension_instances (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, extension_id TEXT NOT NULL, provider_version TEXT NOT NULL,
  generation INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(workspace_id, id),
  UNIQUE(workspace_id, extension_id, generation),
  FOREIGN KEY(workspace_id, extension_id) REFERENCES extension_installations(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS capability_bindings (
  workspace_id TEXT NOT NULL, capability TEXT NOT NULL, major INTEGER NOT NULL, generation INTEGER NOT NULL,
  extension_id TEXT NOT NULL, provider_version TEXT NOT NULL, provider_digest TEXT NOT NULL, schema_id TEXT NOT NULL, instance_id TEXT NOT NULL,
  active INTEGER NOT NULL, PRIMARY KEY(workspace_id, capability, major, generation),
  FOREIGN KEY(workspace_id, instance_id) REFERENCES extension_instances(workspace_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS active_binding
  ON capability_bindings(workspace_id, capability, major) WHERE active=1;
CREATE TABLE IF NOT EXISTS devices (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, kind TEXT NOT NULL,
  label TEXT NOT NULL, capabilities TEXT NOT NULL, pair_hash TEXT, pair_expires_at INTEGER,
  token_hash TEXT, revoked_at INTEGER, PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS connectors (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, kind TEXT NOT NULL,
  settings TEXT NOT NULL, credential_ref TEXT, version INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS scopes (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL,
  kind TEXT NOT NULL, title TEXT NOT NULL, last_activity_seq INTEGER NOT NULL, deleted_at INTEGER,
  PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS scope_listing ON scopes(workspace_id, kind, last_activity_seq DESC, id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS client_views (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, device_id TEXT NOT NULL,
  focus_scope_id TEXT, focus_seq INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, id),
  FOREIGN KEY(workspace_id, focus_scope_id) REFERENCES scopes(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS inputs (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, principal_id TEXT NOT NULL,
  view_id TEXT, anchor_scope_id TEXT, anchor_focus_seq INTEGER, target TEXT,
  connector_id TEXT, source_message_key TEXT, reply_route TEXT, refs TEXT NOT NULL, text TEXT NOT NULL,
  received_seq INTEGER NOT NULL, status TEXT NOT NULL, bound_scope_id TEXT, bound_task_id TEXT,
  digest TEXT NOT NULL, target_issue TEXT, bound_workspace_id TEXT, bound_external_scope_id TEXT,
  PRIMARY KEY(workspace_id, id),
  UNIQUE(workspace_id, connector_id, source_message_key),
  FOREIGN KEY(workspace_id, bound_scope_id) REFERENCES scopes(workspace_id, id),
  CHECK ((view_id IS NOT NULL AND connector_id IS NULL AND source_message_key IS NULL AND reply_route IS NULL)
      OR (view_id IS NULL AND connector_id IS NOT NULL AND source_message_key IS NOT NULL AND reply_route IS NOT NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS outgoing_input_links (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, input_id TEXT NOT NULL, target_workspace_id TEXT NOT NULL,
  target_scope_id TEXT NOT NULL, target_task_id TEXT, mode TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL,
  target_epoch TEXT,
  PRIMARY KEY(workspace_id, id), FOREIGN KEY(workspace_id, input_id) REFERENCES inputs(workspace_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_input_resolution ON outgoing_input_links(workspace_id, input_id)
  WHERE mode='resolve' AND state='PENDING';
CREATE INDEX IF NOT EXISTS pending_input_links ON outgoing_input_links(workspace_id, target_workspace_id, created_at) WHERE state='PENDING';
CREATE INDEX IF NOT EXISTS linked_input_epochs ON outgoing_input_links(workspace_id, target_workspace_id, target_epoch, created_at)
  WHERE state='LINKED';
CREATE TABLE IF NOT EXISTS incoming_input_links (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, source_workspace_id TEXT NOT NULL, source_input_id TEXT NOT NULL,
  scope_id TEXT NOT NULL, task_id TEXT,
  PRIMARY KEY(workspace_id, id), FOREIGN KEY(workspace_id, scope_id) REFERENCES scopes(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS pending_inputs ON inputs(workspace_id, status, received_seq) WHERE status!='BOUND';
CREATE INDEX IF NOT EXISTS input_scope_history ON inputs(workspace_id, bound_scope_id, received_seq) WHERE bound_scope_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS channel_threads (
  workspace_id TEXT NOT NULL, connector_id TEXT NOT NULL, thread_key TEXT NOT NULL, scope_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, connector_id, thread_key),
  FOREIGN KEY(workspace_id, scope_id) REFERENCES scopes(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS channel_checkpoints (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), connector_id TEXT NOT NULL, stream_key TEXT NOT NULL,
  cursor TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, connector_id, stream_key)
) STRICT;
CREATE TABLE IF NOT EXISTS timeline_entries (
  workspace_id TEXT NOT NULL, scope_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  record_id TEXT NOT NULL, PRIMARY KEY(workspace_id, scope_id, seq),
  FOREIGN KEY(workspace_id, scope_id) REFERENCES scopes(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS turns (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, scope_id TEXT NOT NULL, reply_input_id TEXT NOT NULL,
  through_input_seq INTEGER NOT NULL, status TEXT NOT NULL, task_id TEXT, revision_no INTEGER, run_id TEXT,
  last_chunk_seq INTEGER NOT NULL DEFAULT 0, final_text TEXT, deadline_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, reply_input_id),
  FOREIGN KEY(workspace_id, scope_id) REFERENCES scopes(workspace_id, id),
  FOREIGN KEY(workspace_id, reply_input_id) REFERENCES inputs(workspace_id, id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_running_turn ON turns(workspace_id, scope_id) WHERE status='RUNNING';
CREATE TABLE IF NOT EXISTS turn_chunks (
  workspace_id TEXT NOT NULL, turn_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
  PRIMARY KEY(workspace_id, turn_id, seq),
  FOREIGN KEY(workspace_id, turn_id) REFERENCES turns(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS events (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, scope_id TEXT NOT NULL, connector_id TEXT NOT NULL,
  source_key TEXT NOT NULL, occurred_at INTEGER NOT NULL, payload_ref TEXT NOT NULL,
  read_at INTEGER, disposition TEXT NOT NULL DEFAULT 'INFORMATIONAL', version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, connector_id, source_key),
  FOREIGN KEY(workspace_id, scope_id) REFERENCES scopes(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS tasks (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, home_scope_id TEXT NOT NULL, origin TEXT NOT NULL,
  origin_event_id TEXT, title TEXT NOT NULL, current_revision_no INTEGER NOT NULL, current_run_id TEXT NOT NULL,
  version INTEGER NOT NULL, status TEXT NOT NULL, completed_at INTEGER, archived_at INTEGER,
  PRIMARY KEY(workspace_id, id), FOREIGN KEY(workspace_id, home_scope_id) REFERENCES scopes(workspace_id, id),
  FOREIGN KEY(workspace_id, id, current_revision_no, current_run_id)
    REFERENCES runs(workspace_id, task_id, revision_no, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE IF NOT EXISTS task_revisions (
  workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, revision_no INTEGER NOT NULL, objective TEXT NOT NULL,
  input_refs TEXT NOT NULL, constraints_json TEXT NOT NULL, acceptance TEXT NOT NULL, source_input_id TEXT,
  PRIMARY KEY(workspace_id, task_id, revision_no),
  FOREIGN KEY(workspace_id, task_id) REFERENCES tasks(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS runs (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT NOT NULL, revision_no INTEGER NOT NULL,
  mode TEXT NOT NULL, status TEXT NOT NULL, plan_digest TEXT,
  dispatch_limit INTEGER NOT NULL DEFAULT 0, dispatched INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, task_id, revision_no, id),
  FOREIGN KEY(workspace_id, task_id, revision_no) REFERENCES task_revisions(workspace_id, task_id, revision_no)
) STRICT;
CREATE INDEX IF NOT EXISTS task_runs ON runs(workspace_id, task_id);
CREATE TABLE IF NOT EXISTS notifications (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, turn_id TEXT, event_id TEXT, connector_id TEXT NOT NULL,
  target_ref TEXT NOT NULL, target_key TEXT NOT NULL, reason_key TEXT NOT NULL, status TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL, PRIMARY KEY(workspace_id, id),
  UNIQUE(workspace_id, turn_id, connector_id, target_key, reason_key),
  UNIQUE(workspace_id, event_id, connector_id, target_key, reason_key),
  FOREIGN KEY(workspace_id, turn_id) REFERENCES turns(workspace_id, id),
  FOREIGN KEY(workspace_id, event_id) REFERENCES events(workspace_id, id),
  CHECK ((turn_id IS NULL) != (event_id IS NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS grants (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, connector_id TEXT NOT NULL,
  resource_scope TEXT NOT NULL, actions TEXT NOT NULL, limits TEXT NOT NULL, expires_at INTEGER NOT NULL,
  revoked_at INTEGER, version INTEGER NOT NULL, PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS grant_lookup ON grants(workspace_id, connector_id, resource_scope) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS approvals (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, operation_id TEXT NOT NULL, params_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL, decision TEXT, PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, operation_id)
) STRICT;
CREATE TABLE IF NOT EXISTS uploads (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, actor_id TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, mime TEXT NOT NULL, expires_at INTEGER NOT NULL,
  received INTEGER NOT NULL DEFAULT 0, version_id TEXT,
  PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS artifacts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, actor_id TEXT NOT NULL, title TEXT NOT NULL,
  PRIMARY KEY(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS artifact_versions (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, artifact_id TEXT NOT NULL, sha256 TEXT NOT NULL,
  size INTEGER NOT NULL, mime TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, id), FOREIGN KEY(workspace_id, artifact_id) REFERENCES artifacts(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS work_items (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, kind TEXT NOT NULL,
  capability TEXT NOT NULL, contract_major INTEGER NOT NULL, connector_id TEXT, credential_connector_id TEXT, provider_id TEXT,
  provider_version TEXT, provider_digest TEXT, binding_generation INTEGER, spec TEXT NOT NULL, lane INTEGER NOT NULL,
  state TEXT NOT NULL, created_at INTEGER NOT NULL, wake_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0, retry_limit INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0, attempt_id TEXT, checkpoint_version_id TEXT, wait_reason TEXT,
  run_id TEXT, scope_id TEXT, required INTEGER NOT NULL DEFAULT 1, result TEXT, output_refs TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY(workspace_id, id),
  FOREIGN KEY(workspace_id, run_id) REFERENCES runs(workspace_id, id),
  FOREIGN KEY(workspace_id, scope_id) REFERENCES scopes(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS due_work ON work_items(workspace_id, capability, contract_major, lane, wake_at, created_at)
  WHERE state IN ('READY', 'RECONCILE');
CREATE INDEX IF NOT EXISTS work_deadline ON work_items(workspace_id, deadline_at) WHERE state IN ('WAITING', 'READY', 'BLOCKED');
CREATE INDEX IF NOT EXISTS scope_work ON work_items(workspace_id, scope_id, lane, state);
CREATE INDEX IF NOT EXISTS bash_connector_work ON work_items(workspace_id, connector_id) WHERE kind='TURN_TOOL';
CREATE INDEX IF NOT EXISTS bash_turn_work ON work_items(workspace_id, json_extract(spec,'$.turnId'))
  WHERE kind='TURN_TOOL';
CREATE INDEX IF NOT EXISTS run_work ON work_items(workspace_id, run_id, state);
CREATE TABLE IF NOT EXISTS step_dependencies (
  workspace_id TEXT NOT NULL, step_id TEXT NOT NULL, depends_on_step_id TEXT NOT NULL,
  PRIMARY KEY(workspace_id, step_id, depends_on_step_id),
  FOREIGN KEY(workspace_id, step_id) REFERENCES work_items(workspace_id, id),
  FOREIGN KEY(workspace_id, depends_on_step_id) REFERENCES work_items(workspace_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS attempts (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, work_id TEXT NOT NULL, worker_id TEXT NOT NULL,
  instance_generation INTEGER NOT NULL, generation INTEGER NOT NULL, purpose TEXT NOT NULL,
  lease_token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL,
  PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, work_id, generation),
  FOREIGN KEY(workspace_id, work_id) REFERENCES work_items(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS active_attempts ON attempts(workspace_id, expires_at) WHERE state='ACTIVE';
CREATE INDEX IF NOT EXISTS worker_attempts ON attempts(workspace_id, worker_id) WHERE state='ACTIVE';
CREATE TABLE IF NOT EXISTS operations (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, work_id TEXT NOT NULL, notification_id TEXT,
  connector_id TEXT NOT NULL, action_kind TEXT NOT NULL, resource_key TEXT,
  params TEXT NOT NULL, params_digest TEXT NOT NULL, status TEXT NOT NULL,
  dispatch_generation INTEGER NOT NULL DEFAULT 0, dispatch_attempt_id TEXT,
  external_ref TEXT, external_sequence INTEGER, outcome TEXT, effect TEXT, grant_id TEXT,
  recovery_uncertain INTEGER NOT NULL DEFAULT 0, evidence_conflict TEXT,
  PRIMARY KEY(workspace_id, id), UNIQUE(workspace_id, work_id), UNIQUE(workspace_id, notification_id),
  FOREIGN KEY(workspace_id, work_id) REFERENCES work_items(workspace_id, id),
  FOREIGN KEY(workspace_id, notification_id) REFERENCES notifications(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS live_resource ON operations(workspace_id, connector_id, resource_key)
  WHERE status IN ('PREPARED', 'DISPATCHED', 'WAIT_EXTERNAL', 'RECONCILE');
CREATE INDEX IF NOT EXISTS unresolved_partial ON operations(workspace_id, id) WHERE status='RESOLVED' AND effect='PARTIAL';
CREATE INDEX IF NOT EXISTS operation_external_ref ON operations(workspace_id, connector_id, external_ref);
CREATE TABLE IF NOT EXISTS operation_dispatches (
  workspace_id TEXT NOT NULL, operation_id TEXT NOT NULL, generation INTEGER NOT NULL,
  grant_id TEXT, authorized_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, operation_id, generation),
  FOREIGN KEY(workspace_id, operation_id) REFERENCES operations(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS grant_usage ON operation_dispatches(workspace_id, grant_id);
CREATE TABLE IF NOT EXISTS operation_receipts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), connector_id TEXT NOT NULL, receipt_key TEXT NOT NULL,
  operation_id TEXT, dispatch_generation INTEGER, payload TEXT NOT NULL, digest TEXT NOT NULL, received_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, connector_id, receipt_key),
  FOREIGN KEY(workspace_id, operation_id) REFERENCES operations(workspace_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS unattached_external_receipts
  ON operation_receipts(workspace_id, connector_id, json_extract(payload,'$.externalRef'), received_at) WHERE operation_id IS NULL;
CREATE TABLE IF NOT EXISTS execution_entries (
  workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, seq INTEGER NOT NULL, work_id TEXT, operation_id TEXT,
  kind TEXT NOT NULL, actor TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, run_id, seq), FOREIGN KEY(workspace_id, run_id) REFERENCES runs(workspace_id, id)
) STRICT;
`;
