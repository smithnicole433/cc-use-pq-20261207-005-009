import { ensure, hash, hex, id, int, shape, text } from '../exchange/wire.js';
import { event, json, parse } from './database.js';

function checkContent(content) {
  shape(content, ['kind', 'summary'], ['note']);
  ensure(content.kind === 'synthetic-lab-summary', 'FORMAT', '报告类别无效');
  text(content.summary, 3500);
  if (content.note !== undefined) {
    text(content.note, 5000);
  }
}

function wireRecord(row) {
  return {
    report: row.report,
    version: row.version,
    referral: row.referral,
    subject: row.subject,
    content: parse(row.content),
    previous: row.previous,
    signedAt: row.signed_at,
    issuer: row.issuer,
  };
}

export function validateReport(report) {
  shape(report, ['report', 'version', 'referral', 'subject', 'content', 'previous', 'signedAt', 'issuer']);
  id(report.report);
  int(report.version, 1, 1_000_000);
  id(report.referral);
  id(report.subject);
  id(report.issuer);
  int(report.signedAt);
  checkContent(report.content);
  if (report.version === 1) {
    ensure(report.previous === null, 'FORMAT', '首份报告不能携带前序摘要');
  } else {
    hex(report.previous);
  }
  return report;
}

export class Reports {
  constructor(db, institution) {
    this.db = db;
    this.institution = institution;
  }

  issue(input, now) {
    shape(input, ['report', 'referral', 'subject', 'expectedVersion', 'content']);
    const latest = this.latestSource(id(input.report));
    int(input.expectedVersion, 0, 999_999);
    ensure((latest?.version ?? 0) === input.expectedVersion, 'VERSION_CONFLICT', '报告版本已经变化');
    if (latest) {
      ensure(latest.referral === input.referral && latest.subject === input.subject,
        'REPORT_SCOPE', '修订不可改变病例令牌或转诊标识');
    }
    const report = validateReport({
      report: input.report,
      version: input.expectedVersion + 1,
      referral: input.referral,
      subject: input.subject,
      issuer: this.institution,
      previous: latest?.content_hash ?? null,
      signedAt: now,
      content: input.content,
    });
    const digest = hash(report);
    this.db.run('INSERT INTO reports VALUES (?,?,?,?,?,?,?,?,?)',
      report.report, report.version, report.referral, report.subject, json(report.content),
      digest, report.previous, report.signedAt, report.issuer);
    return event(report.report, { ...report, digest }, { digest, version: report.version });
  }

  latestSource(report) {
    return this.db.one('SELECT * FROM reports WHERE report=? ORDER BY version DESC LIMIT 1', id(report));
  }

  source(report, version) {
    const result = this.db.one('SELECT * FROM reports WHERE report=? AND version=?', id(report), int(version, 1));
    ensure(result, 'UNKNOWN_REPORT', '签发报告版本不存在');
    const payload = wireRecord(result);
    ensure(hash(payload) === result.content_hash, 'INTEGRITY', '已签发报告与摘要不一致');
    return payload;
  }

  previousAtReceiver(peer, report) {
    return this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? ORDER BY version DESC LIMIT 1',
      id(peer), id(report));
  }

  decide(payload, peer, message, grantId, now) {
    const report = validateReport(payload);
    if (report.issuer !== peer) {
      return { outcome: 'REJECTED', reason: 'ISSUER_MISMATCH' };
    }
    const digest = hash(report);
    const exact = this.db.one('SELECT content_hash FROM received_reports WHERE peer=? AND report=? AND version=?',
      peer, report.report, report.version);
    if (exact) {
      return exact.content_hash === digest
        ? { outcome: 'ALREADY_CURRENT', reason: 'SAME_REPORT' }
        : { outcome: 'REJECTED', reason: 'REPORT_CONFLICT' };
    }
    const previous = this.previousAtReceiver(peer, report.report);
    if (previous && (previous.referral !== report.referral || previous.subject !== report.subject)) {
      return { outcome: 'REJECTED', reason: 'REPORT_SCOPE' };
    }
    if (report.version !== (previous?.version ?? 0) + 1) {
      return { outcome: 'DEFERRED', reason: 'PREDECESSOR_MISSING' };
    }
    if ((previous?.content_hash ?? null) !== report.previous
      || (previous && previous.signed_at > report.signedAt)) {
      return { outcome: 'REJECTED', reason: 'REPORT_CHAIN' };
    }
    this.db.run(`INSERT INTO received_reports(peer,report,version,referral,subject,content,content_hash,previous,
      signed_at,issuer,received_at,source_message,grant_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    peer, report.report, report.version, report.referral, report.subject, json(report.content), digest,
    report.previous, report.signedAt, report.issuer, now, message, grantId);
    return { outcome: 'APPLIED', reason: 'REPORT_ACCEPTED' };
  }

  received(query) {
    shape(query, ['peer', 'report'], ['version']);
    const row = query.version === undefined
      ? this.previousAtReceiver(query.peer, query.report)
      : this.db.one('SELECT * FROM received_reports WHERE peer=? AND report=? AND version=?',
        id(query.peer), id(query.report), int(query.version, 1));
    ensure(row, 'UNKNOWN_REPORT', '没有该接收报告');
    const payload = wireRecord(row);
    ensure(hash(payload) === row.content_hash, 'INTEGRITY', '接收报告与摘要不一致');
    return { ...payload, digest: row.content_hash, receivedAt: row.received_at, sourceMessage: row.source_message };
  }

  timeline(input) {
    shape(input, ['referral'], ['peer']);
    const referral = id(input.referral);
    if (input.peer === undefined) {
      return this.db.all(`SELECT report,version,referral,subject,issuer,content_hash AS digest,signed_at AS signedAt
        FROM reports WHERE referral=? ORDER BY report,version`, referral);
    }
    return this.db.all(`SELECT report,version,referral,subject,issuer,content_hash AS digest,received_at AS receivedAt
      FROM received_reports WHERE referral=? AND peer=? ORDER BY report,version`, referral, id(input.peer));
  }
}
