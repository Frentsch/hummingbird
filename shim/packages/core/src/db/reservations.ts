import Database from 'better-sqlite3';

export type SqliteDb = InstanceType<typeof Database>;

export interface ReservationRow {
  key: number;
  /** Object ID of the redeem request, which identifies a reservation. Null in rows stored before it was. */
  requestId: string | null;
  resId: number;
  ia: bigint;
  ingressId: number;
  egressId: number;
  bw: number;
  startsAt: bigint;
  stopsAt: bigint;
  /** Hummingbird dataplane encoding of the reserved bandwidth, as delivered by the AS. */
  bwEncoding: number;
  /** Authentication key, raw bytes as delivered by the AS. */
  ak: Uint8Array<ArrayBuffer>;
}

export interface ReservationFilter {
  ia?: bigint;
  ingressId?: number;
  egressId?: number;
  bw?: number;
  startsAt?: bigint;
  stopsAt?: bigint;
}

export function ensureReservationSchema(db: SqliteDb) {

  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS reservations (
      key        INTEGER PRIMARY KEY AUTOINCREMENT,
      res_id     INTEGER NOT NULL,
      ia         INTEGER NOT NULL,
      ingress_id INTEGER NOT NULL,
      egress_id  INTEGER NOT NULL,
      bw         INTEGER NOT NULL,
      starts_at  INTEGER NOT NULL,
      stops_at   INTEGER NOT NULL,
      ak         BLOB    NOT NULL,
      bw_encoding INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_res_id  ON reservations(res_id);
    CREATE INDEX IF NOT EXISTS idx_ia      ON reservations(ia);
    CREATE INDEX IF NOT EXISTS idx_ingress ON reservations(ingress_id);
    CREATE INDEX IF NOT EXISTS idx_egress  ON reservations(egress_id);
  `);
  // Databases created before bw_encoding existed: add the column. Their rows keep
  // encoding 0, which was never stored for them.
  const columns = db.prepare(`PRAGMA table_info(reservations)`).all() as { name: string }[];
  if (!columns.some(c => c.name === 'bw_encoding')) {
    db.exec(`ALTER TABLE reservations ADD COLUMN bw_encoding INTEGER NOT NULL DEFAULT 0`);
  }
  if (!columns.some(c => c.name === 'request_id')) {
    db.exec(`ALTER TABLE reservations ADD COLUMN request_id TEXT`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_request_id ON reservations(request_id)`);
}

/** Store a reservation. Does nothing if the one of the same redeem request is already stored. */
export function insertReservation(
  db: SqliteDb,
  row: Omit<ReservationRow, 'key'>,
): void {
  db.prepare(`
    INSERT INTO reservations (request_id, res_id, ia, ingress_id, egress_id, bw, starts_at, stops_at, ak, bw_encoding)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(request_id) DO NOTHING
  `).run(
    row.requestId,
    row.resId,
    row.ia,
    row.ingressId,
    row.egressId,
    row.bw,
    row.startsAt,
    row.stopsAt,
    Buffer.from(row.ak),
    row.bwEncoding,
  );
}

/** Whether the reservation of this redeem request is stored. */
export function hasReservation(db: SqliteDb, requestId: string): boolean {
  return db.prepare(`SELECT 1 FROM reservations WHERE request_id = ?`).get(requestId) !== undefined;
}

interface RawRow {
  key: number;
  request_id: string | null;
  res_id: number;
  ia: bigint;
  ingress_id: number;
  egress_id: number;
  bw: number;
  starts_at: bigint;
  stops_at: bigint;
  // Buffer for rows written as BLOB; string for rows from databases that stored the AK as TEXT.
  ak: Buffer | string;
  bw_encoding: bigint;
}

export function queryReservations(
  db: SqliteDb,
  filter: ReservationFilter,
): ReservationRow[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filter.ia !== undefined)        { conditions.push('ia = ?');         params.push(filter.ia); }
  if (filter.ingressId !== undefined) { conditions.push('ingress_id = ?'); params.push(filter.ingressId); }
  if (filter.egressId !== undefined)  { conditions.push('egress_id = ?');  params.push(filter.egressId); }
  if (filter.bw !== undefined)        { conditions.push('bw = ?');         params.push(filter.bw); }
  if (filter.startsAt !== undefined)  { conditions.push('starts_at = ?');  params.push(filter.startsAt); }
  if (filter.stopsAt !== undefined)   { conditions.push('stops_at = ?');   params.push(filter.stopsAt); }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = db.prepare<unknown[], RawRow>(`SELECT * FROM reservations ${where}`);
  stmt.safeIntegers(true);

  return stmt.all(...params).map((r: RawRow) => ({
    key:       Number(r.key),
    requestId: r.request_id,
    resId:     Number(r.res_id),
    ia:        r.ia,
    ingressId: Number(r.ingress_id),
    egressId:  Number(r.egress_id),
    bw:        Number(r.bw),
    startsAt:  r.starts_at,
    stopsAt:   r.stops_at,
    bwEncoding: Number(r.bw_encoding),
    ak:        typeof r.ak === 'string' ? new TextEncoder().encode(r.ak) : new Uint8Array(r.ak),
  }));
}
