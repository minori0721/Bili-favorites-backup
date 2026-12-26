import type Database from 'better-sqlite3';

interface FolderSummarySqlRow { total: number; active_total: number; historical_total: number; uploaded: number; pending: number; pending_unavailable: number; uploaded_unavailable: number; }

const processed = "r.backup_status IN ('uploaded','verified','partial_verified')";
const unavailable = "v.bili_status='unavailable' AND r.self_visible=0";
const archivedUnavailable = `(${processed}) AND r.self_visible=0 AND r.source_kind!='manual' AND (r.favorite_unavailable=1 OR v.bili_status='unavailable')`;
const base = 'FROM favorite_relations r JOIN videos v ON v.bvid=r.bvid WHERE r.user_id=? AND r.media_id=?';

export class FolderPages {
  private readonly summaries = new Map<string, FolderSummarySqlRow>();
  private revision = '';
  constructor(private readonly connection: () => Database.Database) {}

  private summary(db: Database.Database, userId: string, mediaId: number) {
    // Own writes and commits from other connections use different counters.
    // Never retain an uncommitted result, including during nested savepoints.
    const key = JSON.stringify([userId, mediaId]);
    if (!db.inTransaction) {
      const revision = db.prepare("SELECT total_changes() || ':' || data_version FROM pragma_data_version").pluck().get() as string;
      if (revision !== this.revision) {
        this.summaries.clear();
        this.revision = revision;
      }
      const cached = this.summaries.get(key);
      if (cached) return cached;
    }
    const summary = db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN r.active_in_favorite=1 THEN 1 ELSE 0 END) AS active_total,
        SUM(CASE WHEN r.active_in_favorite=0 THEN 1 ELSE 0 END) AS historical_total,
        SUM(CASE WHEN ${processed} THEN 1 ELSE 0 END) AS uploaded,
        SUM(CASE WHEN NOT (${processed}) AND NOT (${unavailable}) THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN NOT (${processed}) AND (${unavailable}) THEN 1 ELSE 0 END) AS pending_unavailable,
        SUM(CASE WHEN ${archivedUnavailable} THEN 1 ELSE 0 END) AS uploaded_unavailable
      ${base}
    `).get(userId, mediaId) as FolderSummarySqlRow | undefined;
    const summaryRow: FolderSummarySqlRow = summary || {
      total: 0, active_total: 0, historical_total: 0, uploaded: 0, pending: 0,
      pending_unavailable: 0, uploaded_unavailable: 0,
    };
    if (!db.inTransaction) {
      if (this.summaries.size >= 64) this.summaries.delete(this.summaries.keys().next().value!);
      this.summaries.set(key, summaryRow);
    }
    return summaryRow;
  }

  page(userId: string, mediaId: number, filter: string, offset: number, limit: number) {
    const db = this.connection();
    const summaryRow = this.summary(db, userId, mediaId);
    const [filterSql, count] = filter === 'uploaded' ? [processed, summaryRow.uploaded]
      : filter === 'pending' ? [`NOT (${processed}) AND NOT (${unavailable})`, summaryRow.pending]
      : filter === 'pending_unavailable' ? [`NOT (${processed}) AND (${unavailable})`, summaryRow.pending_unavailable]
      : filter === 'uploaded_unavailable' ? [archivedUnavailable, summaryRow.uploaded_unavailable]
      : ['1=1', summaryRow.total];
    const rows = db.prepare(`
      SELECT r.payload_json AS relation_json, v.payload_json AS video_json
      ${base} AND (${filterSql})
      ORDER BY r.active_in_favorite DESC,
        CASE WHEN r.active_in_favorite=1 AND r.fav_order IS NULL THEN 1 ELSE 0 END,
        CASE WHEN r.active_in_favorite=1 THEN r.fav_order END ASC,
        r.last_seen_at DESC,
        r.bvid ASC
      LIMIT ? OFFSET ?
    `).all(userId, mediaId, Math.max(1, limit), Math.max(0, offset)) as Array<{ relation_json: string; video_json: string }>;
    return {
      rows,
      totalFiltered: Number(count || 0),
      summary: {
        total: Number(summaryRow.total || 0), activeTotal: Number(summaryRow.active_total || 0),
        historicalTotal: Number(summaryRow.historical_total || 0), uploaded: Number(summaryRow.uploaded || 0), pending: Number(summaryRow.pending || 0),
        pendingUnavailable: Number(summaryRow.pending_unavailable || 0), uploadedUnavailable: Number(summaryRow.uploaded_unavailable || 0),
      },
    };
  }
}
