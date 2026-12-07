import { DatabaseSync } from 'node:sqlite';
import { canonical, ensure, hash, int } from '../exchange/wire.js';

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS peers (
    institution TEXT PRIMARY KEY,
    card TEXT NOT NULL,
    created INTEGER NOT NULL,
    disabled INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS grants (
    id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('out', 'in')),
    peer TEXT NOT NULL REFERENCES peers(institution),
    referral TEXT NOT NULL,
    subject TEXT NOT NULL,
    purpose TEXT NOT NULL,
    starts INTEGER NOT NULL,
    ends INTEGER NOT NULL,
    allowance INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0 CHECK(used >= 0 AND used <= allowance),
    reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0 AND reserved <= allowance),
    withdrawn INTEGER,
    reason TEXT,
    PRIMARY KEY(id, direction)
) STRICT;
CREATE TABLE IF NOT EXISTS reports (
    report TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version > 0),
    referral TEXT NOT NULL,
    subject TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    previous TEXT,
    signed_at INTEGER NOT NULL,
    issuer TEXT NOT NULL,
    PRIMARY KEY(report, version)
) STRICT;
CREATE INDEX IF NOT EXISTS report_referral ON reports(referral, report, version);
CREATE TABLE IF NOT EXISTS outgoing (
    message TEXT PRIMARY KEY,
    peer TEXT NOT NULL REFERENCES peers(institution),
    grant_id TEXT NOT NULL,
    report TEXT NOT NULL,
    version INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'PUSH' CHECK(kind IN ('PUSH','PULL')),
    pull_request TEXT,
    packet TEXT NOT NULL,
    packet_hash TEXT NOT NULL,
    created INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('READY','OFFERED','DEFERRED','DELIVERED','REJECTED','STOPPED')),
    offer_count INTEGER NOT NULL DEFAULT 0,
    offered_at INTEGER,
    receipt TEXT,
    receipt_at INTEGER,
    stop_reason TEXT,
    FOREIGN KEY(report, version) REFERENCES reports(report, version)
) STRICT;
CREATE INDEX IF NOT EXISTS outgoing_peer ON outgoing(peer, state, created);
CREATE UNIQUE INDEX IF NOT EXISTS outgoing_active_unique
    ON outgoing(grant_id, report, version)
    WHERE state IN ('READY','OFFERED','DEFERRED');
CREATE TABLE IF NOT EXISTS incoming (
    peer TEXT NOT NULL REFERENCES peers(institution),
    message TEXT NOT NULL,
    packet_hash TEXT NOT NULL,
    packet TEXT,
    outcome TEXT NOT NULL,
    reason TEXT NOT NULL,
    last_attempt INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    receipt TEXT NOT NULL,
    PRIMARY KEY(peer, message)
) STRICT;
CREATE INDEX IF NOT EXISTS incoming_pending ON incoming(outcome, expires, message);
CREATE TABLE IF NOT EXISTS received_reports (
    peer TEXT NOT NULL REFERENCES peers(institution),
    report TEXT NOT NULL,
    version INTEGER NOT NULL,
    referral TEXT NOT NULL,
    subject TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    previous TEXT,
    signed_at INTEGER NOT NULL,
    issuer TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    source_message TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    PRIMARY KEY(peer, report, version),
    FOREIGN KEY(peer, source_message) REFERENCES incoming(peer, message)
        DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX IF NOT EXISTS received_referral ON received_reports(referral, peer, report, version);
CREATE TABLE IF NOT EXISTS pull_requests (
    role TEXT NOT NULL CHECK(role IN ('requester','responder')),
    request TEXT NOT NULL,
    peer TEXT NOT NULL REFERENCES peers(institution),
    grant_id TEXT NOT NULL,
    referral TEXT NOT NULL,
    subject TEXT NOT NULL,
    purpose TEXT NOT NULL,
    report TEXT NOT NULL,
    version INTEGER,
    ttl_ms INTEGER,
    state TEXT NOT NULL,
    reason TEXT NOT NULL,
    note TEXT,
    message TEXT,
    packet TEXT,
    packet_hash TEXT,
    expires INTEGER,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    request_doc TEXT NOT NULL,
    answer_doc TEXT,
    PRIMARY KEY(role, request)
) STRICT;
CREATE INDEX IF NOT EXISTS pull_referral ON pull_requests(role, peer, referral, request);
CREATE INDEX IF NOT EXISTS pull_message ON pull_requests(role, message);
CREATE INDEX IF NOT EXISTS pull_expiry ON pull_requests(role, state, expires);
CREATE TABLE IF NOT EXISTS audit (
    number INTEGER PRIMARY KEY,
    time INTEGER NOT NULL,
    action TEXT NOT NULL,
    reference TEXT NOT NULL,
    detail_hash TEXT NOT NULL,
    prior TEXT,
    entry_hash TEXT NOT NULL
) STRICT;
`;

const currentSchemaVersion = 2;

const MIGRATIONS = {
  2(sql, run) {
    const grantColumns = sql.prepare('PRAGMA table_info(grants)').all();
    if (!grantColumns.some((column) => column.name === 'reserved')) {
      run('ALTER TABLE grants ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0');
    }
    const outgoingColumns = sql.prepare('PRAGMA table_info(outgoing)').all();
    if (!outgoingColumns.some((column) => column.name === 'kind')) {
      run('ALTER TABLE outgoing ADD COLUMN kind TEXT NOT NULL DEFAULT \'PUSH\'');
      run('ALTER TABLE outgoing ADD COLUMN pull_request TEXT');
      run('CREATE TABLE outgoing_copy AS SELECT * FROM outgoing');
      run('DROP TABLE outgoing');
      run(`CREATE TABLE outgoing (
        message TEXT PRIMARY KEY,
        peer TEXT NOT NULL REFERENCES peers(institution),
        grant_id TEXT NOT NULL,
        report TEXT NOT NULL,
        version INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'PUSH' CHECK(kind IN ('PUSH','PULL')),
        pull_request TEXT,
        packet TEXT NOT NULL,
        packet_hash TEXT NOT NULL,
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('READY','OFFERED','DEFERRED','DELIVERED','REJECTED','STOPPED')),
        offer_count INTEGER NOT NULL DEFAULT 0,
        offered_at INTEGER,
        receipt TEXT,
        receipt_at INTEGER,
        stop_reason TEXT,
        FOREIGN KEY(report, version) REFERENCES reports(report, version)
      ) STRICT`);
      run(`INSERT INTO outgoing(message,peer,grant_id,report,version,kind,pull_request,packet,packet_hash,
        created,expires,state,offer_count,offered_at,receipt,receipt_at,stop_reason)
        SELECT message,peer,grant_id,report,version,kind,pull_request,packet,packet_hash,created,expires,state,
        offer_count,offered_at,receipt,receipt_at,stop_reason FROM outgoing_copy`);
      run('DROP TABLE outgoing_copy');
    }
    run('CREATE INDEX IF NOT EXISTS outgoing_peer ON outgoing(peer, state, created)');
    run(`CREATE UNIQUE INDEX IF NOT EXISTS outgoing_active_unique
      ON outgoing(grant_id, report, version) WHERE state IN ('READY','OFFERED','DEFERRED')`);
    run(`CREATE TABLE IF NOT EXISTS pull_requests (
      role TEXT NOT NULL CHECK(role IN ('requester','responder')),
      request TEXT NOT NULL,
      peer TEXT NOT NULL REFERENCES peers(institution),
      grant_id TEXT NOT NULL,
      referral TEXT NOT NULL,
      subject TEXT NOT NULL,
      purpose TEXT NOT NULL,
      report TEXT NOT NULL,
      version INTEGER,
      ttl_ms INTEGER,
      state TEXT NOT NULL,
      reason TEXT NOT NULL,
      note TEXT,
      message TEXT,
      packet TEXT,
      packet_hash TEXT,
      expires INTEGER,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      request_doc TEXT NOT NULL,
      answer_doc TEXT,
      PRIMARY KEY(role, request)
    ) STRICT`);
    run('CREATE INDEX IF NOT EXISTS pull_referral ON pull_requests(role, peer, referral, request)');
    run('CREATE INDEX IF NOT EXISTS pull_message ON pull_requests(role, message)');
    run('CREATE INDEX IF NOT EXISTS pull_expiry ON pull_requests(role, state, expires)');
  },
};

export function parse(value) {
  return JSON.parse(value);
}

export class Database {
  constructor(path, institution, fingerprint) {
    this.sql = new DatabaseSync(path);
    try {
      this.sql.exec('PRAGMA busy_timeout = 2500; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;');
      this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.sql.exec('BEGIN IMMEDIATE');
      try {
        this.sql.exec(SCHEMA);
        this.run('INSERT OR IGNORE INTO settings(name,value) VALUES (?,?)', 'institution', institution);
        this.run('INSERT OR IGNORE INTO settings(name,value) VALUES (?,?)', 'fingerprint', fingerprint);
        this.run('INSERT OR IGNORE INTO settings(name,value) VALUES (?,?)', 'version', '1');
        const versionRow = this.one('SELECT value FROM settings WHERE name=?', 'version');
        const version = Number(versionRow.value);
        ensure(Number.isInteger(version) && version >= 1 && version <= currentSchemaVersion,
          'VERSION', '数据库版本不兼容');
        for (let next = version + 1; next <= currentSchemaVersion; next += 1) {
          MIGRATIONS[next](this.sql, (...args) => this.run(...args));
          this.run('UPDATE settings SET value=? WHERE name=?', String(next), 'version');
        }
        ensure(this.one('SELECT value FROM settings WHERE name=?', 'institution').value === institution,
          'ROUTE', '数据库已归属另一机构');
        ensure(this.one('SELECT value FROM settings WHERE name=?', 'fingerprint').value === fingerprint,
          'KEY', '数据库已绑定另一套机构公钥');
        this.sql.exec('COMMIT');
      } catch (error) {
        this.sql.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      this.sql.close();
      throw error;
    }
  }

  one(sql, ...args) {
    return this.sql.prepare(sql).get(...args);
  }

  all(sql, ...args) {
    return this.sql.prepare(sql).all(...args);
  }

  run(sql, ...args) {
    return this.sql.prepare(sql).run(...args);
  }

  close() {
    this.sql.close();
  }

  write(now, action, operation) {
    int(now);
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.one('SELECT number, time, entry_hash FROM audit ORDER BY number DESC LIMIT 1');
      ensure(!previous || now >= previous.time, 'CLOCK', '本地办理时钟早于已提交操作');
      const { value, reference, detail } = operation();
      const event = {
        number: (previous?.number ?? 0) + 1,
        time: now,
        action,
        reference,
        detail_hash: hash(detail),
        prior: previous?.entry_hash ?? null,
      };
      this.run(
        'INSERT INTO audit VALUES (?,?,?,?,?,?,?)',
        event.number, now, action, reference, event.detail_hash, event.prior, hash(event),
      );
      this.sql.exec('COMMIT');
      return value;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  read(operation) {
    this.sql.exec('BEGIN');
    try {
      const result = operation();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  audit(after = 0, limit = 100) {
    return this.all('SELECT * FROM audit WHERE number>? ORDER BY number LIMIT ?', int(after), int(limit, 1, 500));
  }

  verifyAudit() {
    let prior = null;
    let number = 0;
    let time = 0;
    const events = this.sql.prepare('SELECT * FROM audit ORDER BY number').iterate();
    for (const entry of events) {
      const { entry_hash, ...event } = entry;
      ensure(event.number === ++number && event.prior === prior && event.time >= time
        && hash(event) === entry_hash, 'AUDIT', '审计连续性核验失败');
      time = event.time;
      prior = entry_hash;
    }
    const integrity = this.one('PRAGMA quick_check').quick_check;
    ensure(integrity === 'ok' && !this.one('PRAGMA foreign_key_check'), 'INTEGRITY', '数据库结构或引用不一致');
    return { events: number, head: prior };
  }
}

export function event(reference, value, detail = value) {
  return { reference, value, detail };
}

export function json(value) {
  return canonical(value);
}
