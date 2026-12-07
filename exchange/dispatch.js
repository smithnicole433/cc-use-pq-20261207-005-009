import { randomUUID } from 'node:crypto';
import {
  checkReceipt, ensure, hash, id, int, seal, shape,
} from './wire.js';
import { event, json, parse } from '../desk/database.js';

export const maximumTtl = 7 * 24 * 60 * 60 * 1000;
const active = ['READY', 'OFFERED', 'DEFERRED'];

function metadata(row) {
  return {
    message: row.message,
    peer: row.peer,
    grantId: row.grant_id,
    report: row.report,
    version: row.version,
    kind: row.kind,
    pullRequest: row.pull_request,
    state: row.state,
    packetHash: row.packet_hash,
    expires: row.expires,
    offerCount: row.offer_count,
    offeredAt: row.offered_at,
    receiptAt: row.receipt_at,
    stopReason: row.stop_reason,
  };
}

export class Dispatch {
  constructor(db, identity, authority, reports) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
  }

  row(message) {
    const value = this.db.one('SELECT * FROM outgoing WHERE message=?', id(message));
    ensure(value, 'UNKNOWN_MESSAGE', '找不到送件');
    return value;
  }

  prepare(input, now) {
    shape(input, ['grantId', 'report', 'version', 'ttlMs']);
    int(input.ttlMs, 1, maximumTtl);
    const grant = this.authority.requireGrant(input.grantId, 'out');
    const report = this.reports.source(input.report, input.version);
    const before = this.db.one(`SELECT * FROM outgoing WHERE grant_id=? AND report=? AND version=?
      AND state IN ('READY','OFFERED','DEFERRED')`, grant.id, report.report, report.version);
    if (before) {
      return event(before.message, metadata(before));
    }
    const violation = this.authority.activeGrant(grant, {
      peer: grant.peer,
      referral: report.referral,
      subject: report.subject,
      purpose: grant.purpose,
    }, now, { consume: true });
    ensure(!violation, violation, '报告不符合发送许可');
    const peer = this.authority.peer(grant.peer);
    const message = randomUUID();
    const expires = Math.min(now + input.ttlMs, grant.ends);
    const packet = seal({
      message, expires, now,
      payload: { grantId: grant.id, purpose: grant.purpose, report },
      from: this.identity,
      to: peer,
    });
    this.authority.consume(grant);
    const digest = hash(packet);
    this.db.run(`INSERT INTO outgoing(message,peer,grant_id,report,version,packet,packet_hash,created,expires,state)
      VALUES (?,?,?,?,?,?,?,?,?,'READY')`, message, peer.institution, grant.id, report.report, report.version,
    json(packet), digest, now, expires);
    return event(message, metadata(this.row(message)), { digest, grantId: grant.id });
  }

  unavailable(row, now) {
    const peer = this.authority.peerRow(row.peer);
    if (peer.disabled !== null) {
      return 'PEER_DISABLED';
    }
    const grant = this.authority.requireGrant(row.grant_id, 'out');
    if (grant.withdrawn !== null) {
      return 'GRANT_WITHDRAWN';
    }
    if (now >= row.expires) {
      return 'EXPIRED';
    }
    return null;
  }

  offer(message, now) {
    const row = this.row(message);
    if (!active.includes(row.state)) {
      return event(message, metadata(row));
    }
    const stopped = this.unavailable(row, now);
    if (stopped) {
      this.stopOutgoing(message, stopped);
      return event(message, metadata(this.row(message)));
    }
    const packet = parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '待送密封件摘要不一致');
    const firstOffer = row.offer_count === 0;
    const next = row.state === 'DEFERRED' ? row.state : 'OFFERED';
    this.db.run('UPDATE outgoing SET state=?,offer_count=offer_count+1,offered_at=? WHERE message=?',
      next, now, message);
    if (firstOffer && row.kind === 'PULL') {
      const grant = this.authority.requireGrant(row.grant_id, 'out');
      this.authority.release(grant);
      this.authority.consume(grant);
    }
    return event(message, { ...metadata(this.row(message)), packet }, { digest: row.packet_hash, state: next });
  }

  expire(peer, now, limit) {
    const rows = this.db.all(`SELECT message FROM outgoing WHERE state IN ('READY','OFFERED','DEFERRED')
      AND expires<=? AND (? IS NULL OR peer=?) ORDER BY expires,message LIMIT ?`, now, peer, peer, limit);
    for (const { message } of rows) {
      this.stopOutgoing(message, 'EXPIRED');
    }
    return rows.map(({ message }) => message);
  }

  stopOutgoing(message, reason) {
    const row = this.row(message);
    this.db.run('UPDATE outgoing SET state=\'STOPPED\',stop_reason=? WHERE message=?', reason, message);
    if (row.kind === 'PULL' && row.state !== 'STOPPED') {
      this.authority.release(this.authority.requireGrant(row.grant_id, 'out'));
    }
  }

  stopGrant(grant, reason) {
    const rows = this.db.all(`SELECT message FROM outgoing WHERE grant_id=?
      AND state IN ('READY','OFFERED','DEFERRED')`, grant);
    for (const { message } of rows) {
      this.stopOutgoing(message, reason);
    }
    return rows.length;
  }

  stopPeer(peer, reason) {
    const rows = this.db.all(`SELECT message FROM outgoing WHERE peer=?
      AND state IN ('READY','OFFERED','DEFERRED')`, peer);
    for (const { message } of rows) {
      this.stopOutgoing(message, reason);
    }
    return rows.length;
  }

  acceptReceipt(receipt, now) {
    shape(receipt, ['protocol', 'body', 'signature']);
    shape(receipt.body, ['from', 'to', 'message', 'packetHash', 'outcome', 'reason', 'time']);
    const row = this.row(receipt.body.message);
    const other = this.authority.peer(row.peer, false);
    const body = checkReceipt(receipt, other, this.identity);
    ensure(body.packetHash === row.packet_hash && row.offer_count > 0, 'RECEIPT_MISMATCH',
      '回执未对应已实际取出的同一密封件');
    ensure(body.time >= row.created - 300_000 && body.time <= now + 300_000,
      'RECEIPT_TIME', '回执时间超出可接受时差');
    const representation = json(receipt);
    if (row.receipt === representation) {
      return event(row.message, metadata(row), { digest: hash(receipt), replay: true });
    }
    if (row.receipt !== null) {
      const previous = parse(row.receipt).body;
      if (previous.outcome !== 'DEFERRED') {
        if (body.outcome === 'DEFERRED' && body.time <= previous.time) {
          return event(row.message, metadata(row), { digest: hash(receipt), late: true });
        }
        ensure(false, 'RECEIPT_CONFLICT', '已经登记不同的终局回执');
      }
      if (body.time < previous.time) {
        return event(row.message, metadata(row), { digest: hash(receipt), late: true });
      }
    }
    let state;
    if (body.outcome === 'DEFERRED') {
      state = row.state === 'STOPPED' ? row.state : 'DEFERRED';
    } else if (body.outcome === 'REJECTED') {
      state = 'REJECTED';
    } else {
      state = 'DELIVERED';
    }
    this.db.run('UPDATE outgoing SET state=?,receipt=?,receipt_at=? WHERE message=?',
      state, representation, now, row.message);
    return event(row.message, metadata(this.row(row.message)), { digest: hash(receipt), outcome: body.outcome });
  }

  list(query) {
    shape(query, [], ['peer', 'state', 'limit']);
    const peer = query.peer === undefined ? null : id(query.peer);
    const state = query.state ?? null;
    ensure(state === null || [...active, 'DELIVERED', 'REJECTED', 'STOPPED'].includes(state),
      'FORMAT', '未知送件状态');
    const limit = int(query.limit ?? 100, 1, 500);
    return this.db.all(`SELECT * FROM outgoing WHERE (? IS NULL OR peer=?) AND (? IS NULL OR state=?)
      ORDER BY created,message LIMIT ?`, peer, peer, state, state, limit).map(metadata);
  }

  details(message) {
    const row = this.row(message);
    return { ...metadata(row), receipt: row.receipt ? parse(row.receipt) : null };
  }
}
