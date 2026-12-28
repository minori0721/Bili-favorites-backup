import type {StateManager} from '../state.js';

// Never infer ownership from a directory name alone. Include stopped jobs, which
// are not represented in the scheduler's active job count.
export function cacheOwner(state:StateManager,bvid:string,dir:string) {
  const database=state.getDatabase();
  const db=database.db;
  if (database.hasActiveArchiveDeletion() || database.getActivePathMigration()) return 'busy';
  const job=db.prepare<unknown[],{kind:string; status:string}>(`SELECT kind,status FROM jobs
    WHERE (bvid=? OR json_extract(payload_json,'$.localDir')=?)
    AND kind NOT IN ('access_probe','cover') AND status!='completed'
    ORDER BY CASE WHEN status IN ('failed','manual_wait') THEN 0 ELSE 1 END LIMIT 1`).get(bvid,dir);
  if (job) return job.status==='failed'||job.status==='manual_wait'?'protected'
    : job.kind==='upload'||job.kind==='verify_upload'?'upload':'busy';
  if (db.prepare(`SELECT 1 FROM transfer_sessions WHERE (bvid=? OR local_dir=?)
    AND (bvid!=? OR phase NOT IN ('completed','superseded')) LIMIT 1`).get(bvid,dir,bvid)) return 'protected';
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
