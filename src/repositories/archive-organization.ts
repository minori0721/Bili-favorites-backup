import type { StateDatabase } from '../database.js';

export function candidateOwners(state: StateDatabase) {
  return state.db.prepare<[],{userId:string;mediaId:number;bvid:string}>(`
    SELECT user_id AS userId, media_id AS mediaId, bvid FROM favorite_relations
    WHERE instr(payload_json, '"remoteConflictCandidates"') > 0
    AND json_array_length(payload_json,'$.remoteConflictCandidates') > 0`).all();
}

export function candidateBusy(state: StateDatabase, bvid:string, dir:string) {
  const db = state.db;
  return !!db.prepare(`SELECT 1 FROM jobs WHERE
    ((bvid=? AND kind NOT IN ('access_probe','cover')) OR instr(payload_json,?)>0)
    AND NOT (status='failed' AND kind='upload' AND coalesce(json_extract(payload_json,'$.userDisposition'),'')='abandoned'
      AND coalesce(json_extract(payload_json,'$.lifecycleState'),'')='abandoned') LIMIT 1`).get(bvid,dir)
    || !!db.prepare(`SELECT 1 FROM transfer_sessions WHERE phase NOT IN ('completed','superseded')
      AND (bvid=? OR remote_path=?) LIMIT 1`).get(bvid,dir)
    || state.getLocalCleanupPlans(bvid).length > 0;
}

export function directoryReferenced(state: StateDatabase, dir:string) {
  const prefix = dir.toLowerCase()+'/';
  return !!state.db.prepare(`SELECT 1 FROM remote_files WHERE instr(lower(remote_path),?)=1 LIMIT 1`).get(prefix)
    || !!state.db.prepare(`SELECT 1 FROM videos WHERE instr(lower(payload_json),?) > 0 LIMIT 1`).get(prefix);
}

// Scope the cache to one locked operation. total_changes observes our connection,
// data_version observes commits by other SQLite connections.
export function createReferenceCheck(state: StateDatabase, dir:string) {
  const changes=state.db.prepare<[],{version:number;changes:number}>(
    'SELECT data_version AS version, total_changes() AS changes FROM pragma_data_version');
  let previous: ReturnType<typeof changes.get>;
  return ()=>{
    const snapshot=changes.get();
    if (snapshot && previous && snapshot.version===previous.version && snapshot.changes===previous.changes) return false;
    if (directoryReferenced(state,dir)) return true;
    previous=snapshot;
    return false;
  };
}
