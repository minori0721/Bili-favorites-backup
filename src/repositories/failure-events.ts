import type Database from 'better-sqlite3';
import { diagnose, knownCode, readCause } from '../failure-diagnosis.js';

export const FAILURE_EVENTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS failure_events (
    id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, bvid TEXT, stage TEXT NOT NULL,
    cause TEXT NOT NULL, provider_code TEXT, transport TEXT, status_code INTEGER,
    session_id TEXT, generation INTEGER, occurred_at INTEGER NOT NULL,
    result TEXT NOT NULL DEFAULT 'open', ended_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_failure_job ON failure_events(job_id) WHERE result='open';
  CREATE INDEX IF NOT EXISTS idx_failure_session ON failure_events(session_id,generation) WHERE result='open';
  CREATE INDEX IF NOT EXISTS idx_failure_ended ON failure_events(ended_at) WHERE ended_at IS NOT NULL;
`;

// Connection-local triggers share the job transaction and never require an
// external SQLite reader or backup tool to register application functions.
export function trackFailures(db: Database.Database) {
  db.function('bfb_known_code', (value: unknown) => knownCode(value) || null);
  db.function('bfb_failure_cause', (cause: unknown, remoteErrorCode: unknown, kind: unknown, category: unknown, summary: unknown) =>
    readCause(cause) || diagnose({remoteErrorCode, kind, category, summary}));
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS bfb_failure AFTER UPDATE OF status ON jobs
    WHEN NEW.kind IN ('upload','history_upload','verify_upload','download','quality_upload','quality_download','quality_replace','quality_cleanup','access_probe')
      AND OLD.status IN ('leased','running') AND NEW.status IN ('failed','manual_wait','retry_wait')
      AND NEW.last_error IS NOT NULL AND json_valid(NEW.payload_json)
      AND NEW.last_error NOT IN ('Upload queue is full','Download queue is full')
      AND COALESCE(json_extract(NEW.payload_json,'$.userDisposition'),'')!='abandoned'
    BEGIN
      INSERT INTO failure_events(job_id,bvid,stage,cause,provider_code,transport,status_code,session_id,generation,occurred_at)
      SELECT NEW.id, NEW.bvid, CASE WHEN json_extract(p,'$.failureStage')='candidate' THEN 'candidate' ELSE NEW.kind END,
        bfb_failure_cause(json_extract(p,'$.failureCause'),json_extract(p,'$.remoteErrorCode'),
          COALESCE(json_extract(p,'$.recoveryAssessment.kind'),json_extract(p,'$.downloadRecovery.kind'),NEW.kind),
          json_extract(p,'$.downloadRecovery.category'),NEW.last_error),
        bfb_known_code(json_extract(p,'$.remoteErrorCode')),
        CASE json_extract(p,'$.failureTransport') WHEN 'webdav' THEN 'webdav' WHEN 'openlist' THEN 'openlist' END,
        CASE WHEN json_extract(p,'$.failureStatus') BETWEEN 100 AND 599 THEN json_extract(p,'$.failureStatus') END,
        json_extract(p,'$.sessionId'),json_extract(p,'$.sessionGeneration'),NEW.updated_at
      FROM (SELECT NEW.payload_json p);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS bfb_failure_verified AFTER UPDATE OF phase ON transfer_sessions
    WHEN NEW.phase='completed' AND OLD.phase!='completed'
    BEGIN
      UPDATE failure_events SET result='verified',ended_at=NEW.updated_at WHERE result='open'
        AND session_id=NEW.id AND generation=NEW.generation AND stage IN ('upload','history_upload','verify_upload');
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS bfb_failure_abandon AFTER UPDATE OF status ON jobs
    WHEN NEW.status='failed' AND json_valid(NEW.payload_json) AND json_extract(NEW.payload_json,'$.userDisposition')='abandoned'
    BEGIN
      UPDATE failure_events SET result='abandoned',ended_at=NEW.updated_at WHERE job_id=NEW.id AND result='open';
    END;
    -- Disappearance can also mean cancellation, cleanup or a hand-off to verification.
    CREATE TEMP TRIGGER IF NOT EXISTS bfb_failure_close AFTER DELETE ON jobs
    BEGIN
      UPDATE failure_events SET result='closed',ended_at=CAST(strftime('%s','now') AS INTEGER)*1000
        WHERE job_id=OLD.id AND result='open';
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS bfb_failure_trim AFTER INSERT ON failure_events WHEN NEW.id%100=0
    BEGIN
      DELETE FROM failure_events WHERE ended_at IS NOT NULL AND ended_at<NEW.occurred_at-2592000000;
      DELETE FROM failure_events WHERE id<=NEW.id-10000;
    END;
  `);
}
