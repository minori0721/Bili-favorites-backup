import type {StateManager} from '../state.js';

// Never infer ownership from a directory name alone. Include stopped jobs, which
// are not represented in the scheduler's active job count.
export function cacheBlocker(state:StateManager,bvid:string,dir:string) {
  const database=state.getDatabase();
  const db=database.db;
  if (database.hasActiveArchiveDeletion() || database.getActivePathMigration()) return 'busy';
  const job=db.prepare<unknown[],{kind:string; status:string}>(`
    WITH work AS (
      SELECT bvid,kind,status,
        (coalesce(json_extract(payload_json,'$.localDir'),'')=@dir
         OR coalesce(json_extract(payload_json,'$.recoveryOriginalLocalDir'),'')=@dir
         OR EXISTS (SELECT 1 FROM json_each(payload_json,'$.recoverySources') src
                    WHERE src.type='object' AND json_extract(src.value,'$.localDir')=@dir)) AS usesDir,
        coalesce(json_extract(payload_json,'$.awaitingManualRecovery'),0) AS waiting,
        coalesce(json_extract(payload_json,'$.userDisposition'),'')='abandoned'
          OR coalesce(json_extract(payload_json,'$.lifecycleState'),'')='abandoned' AS abandoned
      FROM jobs WHERE kind NOT IN ('access_probe','cover') AND status!='completed'
    )
    SELECT kind,status FROM work WHERE (bvid=@bv OR usesDir)
      AND (status!='failed' OR (NOT abandoned AND (usesDir OR waiting)))
    ORDER BY CASE WHEN status IN ('failed','manual_wait') THEN 0 ELSE 1 END LIMIT 1`).get({bv:bvid,dir});
  if (job) return job.status==='failed'||job.status==='manual_wait'?'protected'
    : job.kind==='upload'||job.kind==='verify_upload'?'upload':'busy';
  if (db.prepare(`SELECT 1 FROM transfer_sessions WHERE (bvid=? OR local_dir=?)
    AND (bvid!=? OR phase NOT IN ('completed','superseded')) LIMIT 1`).get(bvid,dir,bvid)) return 'protected';
  return undefined;
}

export function cacheOwner(state:StateManager,bvid:string,dir:string) {
  const blocker=cacheBlocker(state,bvid,dir);
  if(blocker)return blocker;
  const db=state.getDatabase().db;
  if (!db.prepare(`SELECT 1 FROM transfer_sessions WHERE bvid=? AND local_dir=?
    AND phase IN ('completed','superseded') AND history_only=0 LIMIT 1`).get(bvid,dir)) return 'protected';
  return 'ready';
}

export function reviewReceipt(state:StateManager,bvid:string){
  const key='cache-review:'+bvid;
  return {
    read:()=>state.getDatabase().getMeta(key),
    save:(value:string)=>state.getDatabase().setMeta(key,value),
    clear:()=>state.getDatabase().deleteMeta(key),
  };
}

export function interruptedReviews(state:StateManager){
  return state.getDatabase().db.prepare<[],{key:string}>(
    "SELECT key FROM schema_meta WHERE key GLOB 'cache-review:BV*'").all()
    .map(row=>row.key.slice('cache-review:'.length)).filter(id=>/^BV[A-Za-z0-9]{10}$/.test(id));
}
