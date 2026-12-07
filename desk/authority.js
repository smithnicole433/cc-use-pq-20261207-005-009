import { ensure, hash, id, int, shape, text, validateCard } from '../exchange/wire.js';
import { event, json, parse } from './database.js';

const purposes = ['consultation', 'continuity'];
const maxGrantDuration = 90 * 24 * 3600 * 1000;

function requireDirection(value) {
  ensure(value === 'in' || value === 'out', 'FORMAT', '许可方向需为 in 或 out');
  return value;
}

export class Authority {
  constructor(db, institution) {
    this.db = db;
    this.institution = institution;
  }

  addPeer(card, now) {
    validateCard(card);
    ensure(card.institution !== this.institution, 'ROUTE', '不能将本机构登记为对端');
    const existing = this.peerRow(card.institution);
    if (existing) {
      ensure(existing.card === json(card), 'PEER_CONFLICT', '该对端的公钥已登记');
      return event(card.institution, this.describePeer(existing));
    }
    const reuse = this.db.all('SELECT card FROM peers').some(({ card: saved }) => {
      const other = parse(saved);
      return other.signPublic === card.signPublic || other.boxPublic === card.boxPublic;
    });
    ensure(!reuse, 'PEER_CONFLICT', '另一对端已使用该公钥');
    this.db.run('INSERT INTO peers(institution,card,created) VALUES (?,?,?)', card.institution, json(card), now);
    return event(card.institution, this.describePeer(this.peerRow(card.institution)));
  }

  peerRow(institution) {
    return this.db.one('SELECT * FROM peers WHERE institution=?', id(institution));
  }

  describePeer(row) {
    return {
      institution: row.institution,
      fingerprint: hash(parse(row.card)),
      registered: row.created,
      disabled: row.disabled,
    };
  }

  peer(institution, active = true) {
    const row = this.peerRow(institution);
    ensure(row, 'UNKNOWN_PEER', '对端未登记');
    ensure(!active || row.disabled === null, 'PEER_DISABLED', '对端已停用');
    return parse(row.card);
  }

  disablePeer(input, now) {
    shape(input, ['institution', 'reason']);
    text(input.reason, 300);
    this.peer(input.institution);
    this.db.run('UPDATE peers SET disabled=? WHERE institution=?', now, input.institution);
    return this.describePeer(this.peerRow(input.institution));
  }

  listPeers() {
    return this.db.all('SELECT * FROM peers ORDER BY institution').map((row) => this.describePeer(row));
  }

  addGrant(input, now) {
    shape(input, ['id', 'direction', 'peer', 'referral', 'subject', 'purpose', 'starts', 'ends', 'allowance']);
    const grant = id(input.id);
    const direction = requireDirection(input.direction);
    this.peer(input.peer);
    id(input.referral);
    id(input.subject);
    ensure(purposes.includes(input.purpose), 'FORMAT', '转诊用途无效');
    int(input.starts);
    int(input.ends);
    int(input.allowance, 1, 100);
    ensure(input.ends > Math.max(now, input.starts) && input.ends - input.starts <= maxGrantDuration,
      'FORMAT', '许可生效范围无效');
    const previous = this.grant(grant, direction);
    if (previous) {
      for (const field of ['peer', 'referral', 'subject', 'purpose', 'starts', 'ends', 'allowance']) {
        ensure(previous[field] === input[field], 'GRANT_CONFLICT', '已有许可不能用同一标识改写');
      }
      return event(grant, previous);
    }
    this.db.run(
      'INSERT INTO grants(id,direction,peer,referral,subject,purpose,starts,ends,allowance) VALUES (?,?,?,?,?,?,?,?,?)',
      grant, direction, input.peer, input.referral, input.subject, input.purpose,
      input.starts, input.ends, input.allowance,
    );
    return event(grant, this.grant(grant, direction));
  }

  grant(grant, direction) {
    return this.db.one('SELECT * FROM grants WHERE id=? AND direction=?', id(grant), requireDirection(direction));
  }

  requireGrant(grant, direction) {
    const result = this.grant(grant, direction);
    ensure(result, 'UNKNOWN_GRANT', '许可不存在');
    return result;
  }

  withdraw(input, now) {
    shape(input, ['id', 'direction', 'reason']);
    text(input.reason, 300);
    const grant = this.requireGrant(input.id, input.direction);
    if (grant.withdrawn !== null) {
      ensure(input.reason === grant.reason, 'GRANT_CONFLICT', '许可已撤回且理由不同');
      return grant;
    }
    this.db.run('UPDATE grants SET withdrawn=?,reason=? WHERE id=? AND direction=?',
      now, input.reason, grant.id, grant.direction);
    return this.requireGrant(grant.id, grant.direction);
  }

  activeGrant(grant, scope, now, { consume = false } = {}) {
    if (!grant) {
      return 'UNKNOWN_GRANT';
    }
    if (grant.peer !== scope.peer || grant.subject !== scope.subject
      || grant.referral !== scope.referral || grant.purpose !== scope.purpose) {
      return 'GRANT_SCOPE';
    }
    if (grant.withdrawn !== null) {
      return 'GRANT_WITHDRAWN';
    }
    if (now < grant.starts || now >= grant.ends) {
      return 'GRANT_WINDOW';
    }
    if (consume && grant.used + grant.reserved >= grant.allowance) {
      return 'GRANT_LIMIT';
    }
    return null;
  }

  consume(grant) {
    const result = this.db.run('UPDATE grants SET used=used+1 WHERE id=? AND direction=? AND used<allowance',
      grant.id, grant.direction);
    ensure(result.changes === 1, 'GRANT_LIMIT', '披露次数已耗尽');
  }

  reserve(grant) {
    const result = this.db.run(
      'UPDATE grants SET reserved=reserved+1 WHERE id=? AND direction=? AND used+reserved<allowance',
      grant.id, grant.direction);
    ensure(result.changes === 1, 'GRANT_LIMIT', '可披露额度已被既有承诺占用');
  }

  release(grant) {
    const result = this.db.run(
      'UPDATE grants SET reserved=reserved-1 WHERE id=? AND direction=? AND reserved>0',
      grant.id, grant.direction);
    ensure(result.changes === 1, 'GRANT_LIMIT', '没有可释放的预留披露额度');
  }

  listGrants(peer) {
    if (peer === undefined) {
      return this.db.all('SELECT * FROM grants ORDER BY direction,id');
    }
    return this.db.all('SELECT * FROM grants WHERE peer=? ORDER BY direction,id', id(peer));
  }
}
