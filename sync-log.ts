import db from './database';

export function logSync(entity: string, status: string, processed: number, durationMs: number, message: string): void {
  db.prepare(`
    INSERT INTO sync_log (ts, entity, status, processed, duration_ms, message)
    VALUES (CURRENT_TIMESTAMP, ?, ?, ?, ?, ?)
  `).run(entity, status, processed, durationMs, message);
}

export function setSyncState(entity: string, dataComplete: boolean): void {
  db.prepare(`
    INSERT INTO sync_state (entity, data_complete, last_success_ts, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(entity) DO UPDATE SET
      data_complete = excluded.data_complete,
      last_success_ts = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
  `).run(entity, dataComplete ? 1 : 0);
}

export function getSyncStates(): Record<string, { data_complete: number; last_success_ts: string }> {
  const rows = db.prepare('SELECT entity, data_complete, last_success_ts FROM sync_state').all() as any[];
  return Object.fromEntries(rows.map(r => [r.entity, r]));
}