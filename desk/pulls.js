import { randomUUID } from 'node:crypto';
import {
  checkCollect, checkCommitment, checkPull, checkRelease, createCollect, createCommitment, createPull,
  createRelease, DeskError, ensure, hash, id, int, seal, shape, text,
} from '../exchange/wire.js';
import { event, json, parse } from './database.js';
import { maximumTtl } from '../exchange/dispatch.js';

const requesterTerminal = ['DENIED', 'DELIVERED', 'REJECTED', 'ABANDONED', 'EXPIRED'];
const requesterOpen = ['COMMITTED', 'COLLECTED'];
const requesterRank = {
  PENDING: 0, DENIED: 1, COMMITTED: 2, COLLECTED: 3, ABANDONED: 4, EXPIRED: 4, REJECTED: 5, DELIVERED: 6,
};

function pullSummary(row) {
  return {
    request: row.request,
    peer: row.peer,
    grantId: row.grant_id,
    referral: row.referral,
    subject: row.subject,
    purpose: row.purpose,
    report: row.report,
    requestedVersion: row.version,
    state: row.state,
    reason: row.reason,
    note: row.note,
    message: row.message,
    packetHash: row.packet_hash,
    expires: row.expires,
    created: row.created,
    updated: row.updated,
  };
}

function withAnswer(row) {
  return { ...pullSummary(row), answer: row.answer_doc ? parse(row.answer_doc) : null };
}

function scopeOf(body) {
  return {
    peer: body.from,
    referral: body.referral,
    subject: body.subject,
    purpose: body.purpose,
  };
}

export class Pulls {
  constructor(db, identity, authority, reports, dispatch) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
    this.dispatch = dispatch;
  }

  row(role, request) {
    return this.db.one('SELECT * FROM pull_requests WHERE role=? AND request=?', role, id(request));
  }

  requireRow(role, request) {
    const row = this.row(role, request);
    ensure(row, 'UNKNOWN_REQUEST', '找不到提取请求');
    return row;
  }

  // 接诊方（请求者）以自身已授权身份发起提取请求
  request(input, now) {
    shape(input, ['peer', 'grantId', 'referral', 'subject', 'purpose', 'report', 'ttlMs'], ['version']);
    const peer = this.authority.peer(input.peer);
    const grant = this.authority.requireGrant(input.grantId, 'in');
    id(input.referral);
    id(input.subject);
    id(input.report);
    ensure(['consultation', 'continuity'].includes(input.purpose), 'FORMAT', '转诊用途无效');
    const version = input.version === undefined ? null : int(input.version, 1);
    int(input.ttlMs, 1, maximumTtl);
    const violation = this.authority.activeGrant(grant, {
      peer: peer.institution,
      referral: input.referral,
      subject: input.subject,
      purpose: input.purpose,
    }, now);
    ensure(!violation, violation, '本地接收许可不支持该提取请求');
    const request = randomUUID();
    const document = createPull({
      from: this.identity.institution,
      to: peer.institution,
      request,
      grantId: grant.id,
      referral: input.referral,
      subject: input.subject,
      purpose: input.purpose,
      report: input.report,
      version,
      ttlMs: input.ttlMs,
      time: now,
    }, this.identity);
    this.db.run(`INSERT INTO pull_requests(role,request,peer,grant_id,referral,subject,purpose,report,version,
      ttl_ms,state,reason,created,updated,request_doc)
      VALUES ('requester',?,?,?,?,?,?,?,?,?,'PENDING','WAIT_ANSWER',?,?,?)`,
    request, peer.institution, grant.id, input.referral, input.subject, input.purpose, input.report, version,
    input.ttlMs, now, now, json(document));
    return event(request, { ...pullSummary(this.requireRow('requester', request)), pull: document },
      { request, grantId: grant.id });
  }

  // 接诊方登记实验室对请求的签名答复（承诺、拒绝、放弃确认或终结确认）
  acceptAnswer(document, now) {
    shape(document, ['protocol', 'body', 'signature']);
    const sender = this.authority.peer(document.body.from, false);
    const body = checkCommitment(document, sender, this.identity);
    const row = this.requireRow('requester', body.request);
    const pull = checkPull(parse(row.request_doc), this.identity, sender);
    ensure(pull.grantId === body.grantId && pull.report === body.report
      && row.peer === body.from && row.grant_id === body.grantId,
      'REQUEST_MISMATCH', '承诺与原提取请求不一致');
    if (row.answer_doc !== null && row.state === body.state && row.reason === body.reason) {
      return event(body.request, withAnswer(row), { replay: true });
    }
    if (requesterTerminal.includes(row.state)) {
      return event(body.request, withAnswer(row), { replay: true });
    }
    ensure(requesterRank[body.state] >= requesterRank[row.state],
      'REQUEST_STATE', '答复不能把请求退回到较早状态');    const committed = body.state === 'COMMITTED';
    this.db.run(`UPDATE pull_requests SET state=?,reason=?,note=?,message=?,packet=?,packet_hash=?,expires=?,
      answer_doc=?,updated=? WHERE role='requester' AND request=?`,
    body.state, body.reason, body.note, committed ? body.message : row.message, null,
    committed ? body.packetHash : row.packet_hash, committed ? body.expires : row.expires,
    json(document), now, body.request);
    return event(body.request, withAnswer(this.requireRow('requester', body.request)), { state: body.state });
  }

  // 接诊方生成对已承诺请求的取件授权
  collectToken(input, now) {
    shape(input, ['request']);
    const row = this.requireRow('requester', input.request);
    if (row.state === 'EXPIRED' || (row.state === 'COMMITTED' && now >= row.expires)) {
      throw new DeskError('EXPIRED', '承诺已过有效期');
    }
    ensure(['COMMITTED', 'COLLECTED'].includes(row.state), 'REQUEST_STATE', '请求没有可兑现的承诺');
    const peer = this.authority.peer(row.peer, false);
    const collect = this.signedCollect(row, peer, now);
    return event(row.request, { ...pullSummary(row), collect }, { request: row.request });
  }

  signedCollect(row, peer, now) {
    return createCollect({
      from: this.identity.institution,
      to: peer.institution,
      request: row.request,
      time: now,
    }, this.identity);
  }

  // 接诊方登记取件结果：取得承诺版本的密封件
  acceptCollect(document, packet, now) {
    shape(document, ['protocol', 'body', 'signature']);
    ensure(document.protocol === 'referral-collect/1', 'FORMAT', '无法识别取件授权版本');
    const lab = this.authority.peer(document.body.to, false);
    const body = checkCollect(document, this.identity, lab);
    const row = this.requireRow('requester', body.request);
    ensure(!requesterTerminal.includes(row.state), 'REQUEST_STATE', '请求已终结，不能再取件');
    ensure(requesterOpen.includes(row.state), 'REQUEST_STATE', '请求状态不允许取件');
    const header = packet.header;
    ensure(header.from === row.peer && header.to === this.identity.institution, 'ROUTE', '密封件机构绑定不符');
    ensure(row.message === header.message && row.packet_hash === hash(packet),
      'REQUEST_MISMATCH', '取件与承诺的密封件不是同一份');
    if (row.state === 'COLLECTED') {
      return event(row.request, withAnswer(row), { replay: true });
    }
    this.db.run(`UPDATE pull_requests SET state='COLLECTED',reason='COLLECTED',packet=?,updated=?
      WHERE role='requester' AND request=?`, json(packet), now, row.request);
    return event(row.request, withAnswer(this.requireRow('requester', row.request)), { state: 'COLLECTED' });
  }

  // 接诊方明确放弃尚未取件的承诺
  abandon(input, now) {
    shape(input, ['request', 'reason']);
    text(input.reason, 300);
    const row = this.requireRow('requester', input.request);
    const peer = this.authority.peer(row.peer, false);
    ensure(row.state === 'COMMITTED', 'REQUEST_STATE', '只有尚未取件的承诺可以放弃');
    const release = this.signedRelease(row, peer, input.reason, now);
    return event(row.request, { ...pullSummary(row), release }, { request: row.request, reason: input.reason });
  }

  signedRelease(row, peer, reason, now) {
    return createRelease({
      from: this.identity.institution,
      to: peer.institution,
      request: row.request,
      reason,
      time: now,
    }, this.identity);
  }

  // 接诊方登记实验室对放弃承诺的签名确认（一份 ABANDONED 承诺文件）
  acceptReleaseAnswer(document, now) {
    return this.acceptAnswer(document, now);
  }

  // 实验室（响应者）答复接诊方的提取请求
  answerPull(document, now) {
    shape(document, ['protocol', 'body', 'signature']);
    const hospital = this.authority.peer(document.body.from, false);
    const body = checkPull(document, hospital, this.identity);
    const existing = this.row('responder', body.request);
    if (existing) {
      ensure(existing.request_doc === json(document), 'REQUEST_CONFLICT', '同一请求标识对应不同签名请求');
      return event(body.request, withAnswer(existing), { replay: true });
    }
    const grant = this.authority.grant(body.grantId, 'out');
    const deny = (reason) => this.recordDenial(body, document, hospital, reason, now);
    if (!grant) {
      return deny('UNKNOWN_GRANT');
    }
    const violation = this.authority.activeGrant(grant, scopeOf(body), now);
    if (violation) {
      return deny(violation);
    }
    if (body.ttlMs > maximumTtl) {
      return deny('FORMAT');
    }
    let version;
    if (body.version === null) {
      const latest = this.reports.latestSource(body.report);
      if (!latest) {
        return deny('UNKNOWN_REPORT');
      }
      version = latest.version;
    } else {
      version = body.version;
      const target = this.db.one('SELECT 1 FROM reports WHERE report=? AND version=?', body.report, version);
      if (!target) {
        return deny('UNKNOWN_REPORT');
      }
    }
    const report = this.reports.source(body.report, version);
    if (grant.used + grant.reserved >= grant.allowance) {
      return deny('GRANT_LIMIT');
    }
    const duplicate = this.db.one(`SELECT request FROM pull_requests WHERE role='responder' AND grant_id=?
      AND report=? AND version=? AND state IN ('COMMITTED','COLLECTED')`,
    grant.id, body.report, report.version);
    if (duplicate) {
      return deny('COMMITMENT_EXISTS');
    }
    const activeOutgoing = this.db.one(`SELECT message FROM outgoing WHERE grant_id=? AND report=? AND version=?
      AND state IN ('READY','OFFERED','DEFERRED')`, grant.id, body.report, report.version);
    if (activeOutgoing) {
      return deny('COMMITMENT_EXISTS');
    }
    return this.commit(body, document, hospital, grant, report, now);
  }

  recordDenial(body, document, hospital, reason, now) {
    const answer = createCommitment({
      from: this.identity.institution,
      to: hospital.institution,
      request: body.request,
      grantId: body.grantId,
      report: body.report,
      version: null,
      digest: null,
      message: null,
      packetHash: null,
      expires: null,
      state: 'DENIED',
      reason,
      note: null,
      time: now,
    }, this.identity);
    this.db.run(`INSERT INTO pull_requests(role,request,peer,grant_id,referral,subject,purpose,report,version,
      ttl_ms,state,reason,note,message,packet,packet_hash,expires,created,updated,request_doc,answer_doc)
      VALUES ('responder',?,?,?,?,?,?,?,?,?,'DENIED',?,NULL,NULL,NULL,NULL,NULL,?,?,?,?)`,
    body.request, hospital.institution, body.grantId, body.referral, body.subject, body.purpose, body.report,
    body.version, body.ttlMs, reason, now, now, json(document), json(answer));
    return event(body.request, withAnswer(this.requireRow('responder', body.request)),
      { state: 'DENIED', reason });
  }

  commit(body, document, hospital, grant, report, now) {
    const message = randomUUID();
    const expires = Math.min(now + body.ttlMs, grant.ends);
    const packet = seal({
      message, expires, now,
      payload: { grantId: grant.id, purpose: grant.purpose, report },
      from: this.identity,
      to: hospital,
    });
    const digest = hash(packet);
    this.authority.reserve(grant);
    this.db.run(`INSERT INTO outgoing(message,peer,grant_id,report,version,kind,pull_request,packet,packet_hash,
      created,expires,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,'READY')`,
    message, hospital.institution, grant.id, report.report, report.version, 'PULL', message,
    json(packet), digest, now, expires);
    const answer = createCommitment({
      from: this.identity.institution,
      to: hospital.institution,
      request: body.request,
      grantId: grant.id,
      report: report.report,
      version: report.version,
      digest: hash(report),
      message,
      packetHash: digest,
      expires,
      state: 'COMMITTED',
      reason: 'COMMITTED',
      note: null,
      time: now,
    }, this.identity);
    this.db.run(`INSERT INTO pull_requests(role,request,peer,grant_id,referral,subject,purpose,report,version,
      ttl_ms,state,reason,message,packet_hash,expires,created,updated,request_doc,answer_doc)
      VALUES ('responder',?,?,?,?,?,?,?,?,?,'COMMITTED','COMMITTED',?,?,?,?,?,?,?)`,
    body.request, hospital.institution, grant.id, body.referral, body.subject, body.purpose, report.report,
    report.version, body.ttlMs, message, digest, expires, now, now, json(document), json(answer));
    return event(body.request, withAnswer(this.requireRow('responder', body.request)),
      { state: 'COMMITTED', message, digest });
  }

  // 实验室核验取件授权并交回承诺的同一密封件
  fetch(token, now) {
    shape(token, ['protocol', 'body', 'signature']);
    const hospital = this.authority.peer(token.body.from, false);
    const body = checkCollect(token, hospital, this.identity);
    const row = this.requireRow('responder', body.request);
    const pull = checkPull(parse(row.request_doc), hospital, this.identity);
    ensure(pull.request === body.request, 'REQUEST_MISMATCH', '取件授权与请求不符');
    if (row.state === 'COLLECTED' || row.state === 'COMMITTED') {
      const outgoing = this.dispatch.row(row.message);
      if (outgoing.state !== 'STOPPED') {
        const offered = this.dispatch.offer(row.message, now);
        if (row.state === 'COMMITTED') {
          this.db.run(`UPDATE pull_requests SET state='COLLECTED',reason='COLLECTED',updated=?
            WHERE role='responder' AND request=?`, now, row.request);
        }
        return event(row.request, { ...withAnswer(this.requireRow('responder', row.request)), packet: offered.value.packet },
          { state: 'COLLECTED', message: row.message });
      }
      const answer = this.refreshAnswer(row, outgoing.stop_reason, now);
      return event(row.request, withAnswer(this.requireRow('responder', row.request)),
        { state: answer.state, closed: answer.state, reason: outgoing.stop_reason });
    }
    return event(row.request, withAnswer(row), { replay: true, state: row.state });
  }

  refreshAnswer(row, reason, now) {
    const state = reason === 'GRANT_WITHDRAWN' || reason === 'PEER_DISABLED' ? 'REJECTED' : 'EXPIRED';
    const answer = createCommitment({
      from: this.identity.institution,
      to: row.peer,
      request: row.request,
      grantId: row.grant_id,
      report: row.report,
      version: row.version,
      digest: null,
      message: row.message,
      packetHash: row.packet_hash,
      expires: row.expires,
      state,
      reason,
      note: null,
      time: now,
    }, this.identity);
    this.db.run(`UPDATE pull_requests SET state=?,reason=?,answer_doc=?,updated=? WHERE role='responder' AND request=?`,
    state, reason, json(answer), now, row.request);
    return answer.body;
  }

  // 实验室处理接诊方放弃承诺的签名通知
  releasePull(token, now) {
    shape(token, ['protocol', 'body', 'signature']);
    const hospital = this.authority.peer(token.body.from, false);
    const body = checkRelease(token, hospital, this.identity);
    const row = this.requireRow('responder', body.request);
    if (row.state === 'ABANDONED') {
      return event(row.request, withAnswer(row), { replay: true });
    }
    ensure(row.state === 'COMMITTED', 'REQUEST_STATE', '承诺已取件或已终结，不能放弃');
    const answer = createCommitment({
      from: this.identity.institution,
      to: hospital.institution,
      request: row.request,
      grantId: row.grant_id,
      report: row.report,
      version: row.version,
      digest: null,
      message: row.message,
      packetHash: row.packet_hash,
      expires: row.expires,
      state: 'ABANDONED',
      reason: 'ABANDONED',
      note: body.reason,
      time: now,
    }, this.identity);
    this.dispatch.stopOutgoing(row.message, 'ABANDONED');
    this.db.run(`UPDATE pull_requests SET state='ABANDONED',reason='ABANDONED',note=?,answer_doc=?,updated=?
      WHERE role='responder' AND request=?`, body.reason, json(answer), now, row.request);
    return event(row.request, withAnswer(this.requireRow('responder', row.request)),
      { state: 'ABANDONED', released: true });
  }

  // 回执到达后同步请求的最终交付状态
  applyReceiptLink(message, outcome, now) {
    const row = this.db.one("SELECT * FROM pull_requests WHERE role='responder' AND message=?", message);
    if (!row) {
      return null;
    }
    const terminal = ['APPLIED', 'ALREADY_CURRENT'].includes(outcome) ? 'DELIVERED' : 'REJECTED';
    const reason = terminal === 'DELIVERED' ? 'DELIVERED' : outcome;
    if (row.state === terminal) {
      return row;
    }
    const answer = createCommitment({
      from: this.identity.institution,
      to: row.peer,
      request: row.request,
      grantId: row.grant_id,
      report: row.report,
      version: row.version,
      digest: null,
      message: row.message,
      packetHash: row.packet_hash,
      expires: row.expires,
      state: terminal,
      reason,
      note: null,
      time: now,
    }, this.identity);
    this.db.run('UPDATE pull_requests SET state=?,reason=?,answer_doc=?,updated=? WHERE role=? AND request=?',
    terminal, reason, json(answer), now, 'responder', row.request);
    return this.requireRow('responder', row.request);
  }

  // 接收方正式收取后，把本地请求推进到正式交付
  linkIncoming(packetHash, now) {
    const row = this.db.one("SELECT * FROM pull_requests WHERE role='requester' AND packet_hash=? AND state='COLLECTED'",
      packetHash);
    if (!row) {
      return null;
    }
    this.db.run(`UPDATE pull_requests SET state='DELIVERED',reason='DELIVERED',updated=?
      WHERE role='requester' AND request=?`, now, row.request);
    return this.requireRow('requester', row.request);
  }

  // 待重审或终局拒绝时同步请求状态，但已取件事实不消失
  linkIncomingOutcome(packetHash, outcome, reason, now) {
    const row = this.db.one("SELECT * FROM pull_requests WHERE role='requester' AND packet_hash=? AND state='COLLECTED'",
      packetHash);
    if (!row || outcome === 'APPLIED' || outcome === 'ALREADY_CURRENT') {
      return null;
    }
    const state = outcome === 'DEFERRED' ? 'COLLECTED' : 'REJECTED';
    this.db.run('UPDATE pull_requests SET state=?,reason=?,updated=? WHERE role=? AND request=?',
    state, reason, now, 'requester', row.request);
    return this.requireRow('requester', row.request);
  }

  // 到期：响应者释放预留额度，请求者标记本地承诺过期
  expire(role, peer, now, limit) {
    const rows = this.db.all(`SELECT * FROM pull_requests WHERE role=? AND state='COMMITTED' AND expires<=?
      AND (? IS NULL OR peer=?) ORDER BY expires,request LIMIT ?`, role, now, peer, peer, limit);
    const closed = [];
    for (const row of rows) {
      if (role === 'responder') {
        this.dispatch.stopOutgoing(row.message, 'EXPIRED');
        const answer = this.refreshAnswer(this.requireRow('responder', row.request), 'EXPIRED', now);
        closed.push({ request: row.request, state: answer.state, reason: answer.reason });
      } else {
        this.db.run(`UPDATE pull_requests SET state='EXPIRED',reason='EXPIRED',updated=?
          WHERE role='requester' AND request=?`, now, row.request);
        closed.push({ request: row.request, state: 'EXPIRED', reason: 'EXPIRED' });
      }
    }
    return closed;
  }

  list(role, query) {
    shape(query, [], ['peer', 'state', 'limit']);
    const peer = query.peer === undefined ? null : id(query.peer);
    const state = query.state ?? null;
    const limit = int(query.limit ?? 100, 1, 500);
    return this.db.all(`SELECT * FROM pull_requests WHERE role=? AND (? IS NULL OR peer=?)
      AND (? IS NULL OR state=?) ORDER BY created,request LIMIT ?`,
    role, peer, peer, state, state, limit).map(pullSummary);
  }

  details(role, input) {
    shape(input, ['request']);
    return withAnswer(this.requireRow(role, input.request));
  }
}
