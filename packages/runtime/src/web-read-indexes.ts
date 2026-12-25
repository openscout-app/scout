/** Match web ordering expressions, including legacy epoch seconds. Keep these
 * mirrored in drizzle-schema and the managed SQL migration. Invocation status
 * columns are added by earlier repairs, so install these after those repairs. */
export const WEB_READ_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_messages_epoch_id ON messages (CASE WHEN created_at IS NULL THEN NULL WHEN CAST(created_at AS REAL) < 1000000000000 THEN CAST(CAST(created_at AS REAL) * 1000 AS INTEGER) ELSE CAST(created_at AS INTEGER) END DESC, id);
CREATE INDEX IF NOT EXISTS idx_deliveries_failure_epoch_id ON deliveries (CASE WHEN created_at IS NULL THEN NULL WHEN CAST(created_at AS REAL) < 1000000000000 THEN CAST(CAST(created_at AS REAL) * 1000 AS INTEGER) ELSE CAST(created_at AS INTEGER) END DESC, id) WHERE status IN ('failed', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_dispatches_epoch_id ON scout_dispatches (CASE WHEN dispatched_at IS NULL THEN NULL WHEN CAST(dispatched_at AS REAL) < 1000000000000 THEN CAST(CAST(dispatched_at AS REAL) * 1000 AS INTEGER) ELSE CAST(dispatched_at AS INTEGER) END DESC, id);
CREATE INDEX IF NOT EXISTS idx_delivery_attempts_epoch_id ON delivery_attempts (CASE WHEN created_at IS NULL THEN NULL WHEN CAST(created_at AS REAL) < 1000000000000 THEN CAST(CAST(created_at AS REAL) * 1000 AS INTEGER) ELSE CAST(created_at AS INTEGER) END DESC, id);
CREATE INDEX IF NOT EXISTS idx_activity_items_epoch ON activity_items (CASE WHEN ts IS NULL THEN NULL WHEN CAST(ts AS REAL) < 1000000000000 THEN CAST(CAST(ts AS REAL) * 1000 AS INTEGER) ELSE CAST(ts AS INTEGER) END DESC);
CREATE INDEX IF NOT EXISTS idx_invocations_state ON invocations (state);
CREATE INDEX IF NOT EXISTS idx_invocations_requester_recency ON invocations (requester_id, COALESCE(completed_at, started_at, created_at) DESC);
CREATE INDEX IF NOT EXISTS idx_invocations_completed_recovery ON invocations (target_agent_id, COALESCE(conversation_id, ''), COALESCE(completed_at, started_at, 0) DESC) WHERE state = 'completed';
`;

/**
 * Pairing roster read indexes. Migration-only, like the hot-path page indexes:
 * the raw schema and the Drizzle schema do not declare them, so the parity
 * test does not see them.
 *
 * - idx_agents_active_fleet: most registrations are retired or stale, and the
 *   roster and session-id reads filter on exactly this predicate
 *   (`activeAgentMetadataPredicate`), so they visit only live agents.
 * - idx_conversations_direct_natural_key: resolves an agent's operator direct
 *   conversation by natural key, oldest first, instead of reading every
 *   direct conversation.
 */
export const PAIRING_ROSTER_READ_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_agents_active_fleet ON agents (id)
  WHERE COALESCE(json_extract(metadata_json, '$.retiredFromFleet'), 0) != 1
    AND COALESCE(json_extract(metadata_json, '$.staleLocalRegistration'), 0) != 1;
CREATE INDEX IF NOT EXISTS idx_conversations_direct_natural_key
  ON conversations (json_extract(metadata_json, '$.naturalKey'), created_at)
  WHERE kind = 'direct';
`;

/**
 * The attention index maps harness session ids to agents through their
 * endpoints. Most endpoints carry no session, so the index is partial; the
 * read seeks each requested id instead of walking every live agent.
 * Migration-only, like the roster indexes above.
 */
export const AGENT_ENDPOINT_SESSION_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_agent_endpoints_session_updated ON agent_endpoints (session_id, updated_at DESC) WHERE session_id IS NOT NULL";
