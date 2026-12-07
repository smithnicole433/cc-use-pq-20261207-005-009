import { Authority } from './authority.js';
import { Database, event } from './database.js';
import { Reports } from './reports.js';
import { Pulls } from './pulls.js';
import { Dispatch } from '../exchange/dispatch.js';
import { Intake } from '../exchange/intake.js';
import { reconcile } from './reconcile.js';
import { referralView } from './case-view.js';
import { shape, validateIdentity, publicCard, hash, id, int } from '../exchange/wire.js';

export class ExchangeDesk {
  constructor(path, identity, { clock = Date.now } = {}) {
    this.identity = Object.freeze({ ...validateIdentity(identity) });
    this.db = new Database(path, identity.institution, hash(publicCard(identity)));
    this.clock = clock;
    this.authority = new Authority(this.db, identity.institution);
    this.reports = new Reports(this.db, identity.institution);
    this.dispatch = new Dispatch(this.db, this.identity, this.authority, this.reports);
    this.pullDesk = new Pulls(this.db, this.identity, this.authority, this.reports, this.dispatch);
    this.intake = new Intake(this.db, this.identity, this.authority, this.reports, this.pullDesk);
  }

  close() {
    this.db.close();
  }

  change(name, operation) {
    const now = this.clock();
    return this.db.write(now, name, () => operation(now));
  }

  card() {
    return publicCard(this.identity);
  }

  connect(card) {
    return this.change('peer-add', (now) => this.authority.addPeer(card, now));
  }

  disable(input) {
    return this.change('peer-disable', (now) => {
      const peer = this.authority.disablePeer(input, now);
      const stopped = this.dispatch.stopPeer(peer.institution, 'PEER_DISABLED');
      return event(peer.institution, { peer, stopped }, { reason: input.reason, stopped });
    });
  }

  grant(input) {
    return this.change('grant-add', (now) => this.authority.addGrant(input, now));
  }

  withdraw(input) {
    return this.change('grant-withdraw', (now) => {
      const grant = this.authority.withdraw(input, now);
      const stopped = grant.direction === 'out' ? this.dispatch.stopGrant(grant.id, 'GRANT_WITHDRAWN') : 0;
      return event(grant.id, { grant, stopped }, { direction: grant.direction, stopped });
    });
  }

  issue(input) {
    return this.change('report-issue', (now) => this.reports.issue(input, now));
  }

  prepare(input) {
    return this.change('outgoing-prepare', (now) => this.dispatch.prepare(input, now));
  }

  offer(input) {
    shape(input, ['message']);
    return this.change('outgoing-offer', (now) => this.dispatch.offer(input.message, now));
  }

  receive(packet) {
    return this.change('incoming-receive', (now) => this.intake.receive(packet, now));
  }

  retry(input) {
    return this.change('incoming-retry', (now) => this.intake.retry(input, now));
  }

  expire(input = {}) {
    shape(input, [], ['peer', 'limit']);
    const peer = input.peer === undefined ? null : id(input.peer);
    const limit = int(input.limit ?? 100, 1, 500);
    return this.change('expiry-sweep', (now) => {
      if (peer !== null) {
        this.authority.peer(peer, false);
      }
      const stopped = this.dispatch.expire(peer, now, limit);
      const receipts = this.intake.expire(peer, now, limit);
      const closed = this.pullDesk.expire('responder', peer, now, limit)
        .concat(this.pullDesk.expire('requester', peer, now, limit));
      return event(peer ?? this.identity.institution,
        { stopped, receipts, pulls: closed },
        {
          stopped,
          closed: receipts.map(({ message, packetHash }) => ({ message, packetHash })),
          pulls: closed,
        });
    });
  }

  acknowledge(receipt) {
    return this.change('receipt-record', (now) => {
      const result = this.dispatch.acceptReceipt(receipt, now);
      const body = receipt.body;
      const linked = this.pullDesk.applyReceiptLink(body.message, body.outcome, now);
      if (linked) {
        return event(result.reference, result.value, { ...result.detail, pull: linked.state });
      }
      return result;
    });
  }

  pullRequest(input) {
    return this.change('pull-request', (now) => this.pullDesk.request(input, now));
  }

  pullAnswer(document) {
    return this.change('pull-answer', (now) => this.pullDesk.acceptAnswer(document, now));
  }

  pullCollectToken(input) {
    return this.change('pull-collect-token', (now) => this.pullDesk.collectToken(input, now));
  }

  pullCollected(input) {
    shape(input, ['collect', 'packet']);
    return this.change('pull-collected', (now) => this.pullDesk.acceptCollect(input.collect, input.packet, now));
  }

  pullAbandon(input) {
    return this.change('pull-abandon', (now) => this.pullDesk.abandon(input, now));
  }

  pullAbandonAccept(document) {
    return this.change('pull-abandon-accept', (now) => this.pullDesk.acceptReleaseAnswer(document, now));
  }

  pullRespond(document) {
    return this.change('pull-respond', (now) => this.pullDesk.answerPull(document, now));
  }

  pullFetch(token) {
    return this.change('pull-fetch', (now) => this.pullDesk.fetch(token, now));
  }

  pullRelease(token) {
    return this.change('pull-release', (now) => this.pullDesk.releasePull(token, now));
  }

  pulls(query = {}) {
    return this.db.read(() => this.pullDesk.list('requester', query));
  }

  pullDetail(query) {
    return this.db.read(() => this.pullDesk.details('requester', query));
  }

  pullRequests(query = {}) {
    return this.db.read(() => this.pullDesk.list('responder', query));
  }

  pullRequestDetail(query) {
    return this.db.read(() => this.pullDesk.details('responder', query));
  }

  peers() {
    return this.authority.listPeers();
  }

  grants(query = {}) {
    shape(query, [], ['peer']);
    return this.authority.listGrants(query.peer);
  }

  outgoing(query = {}) {
    return this.dispatch.list(query);
  }

  outgoingDetail(query) {
    shape(query, ['message']);
    return this.dispatch.details(query.message);
  }

  incoming(query = {}) {
    return this.intake.list(query);
  }

  incomingDetail(query) {
    return this.intake.details(query);
  }

  report(query) {
    return this.reports.received(query);
  }

  referral(query) {
    return this.db.read(() => referralView(this.db, query));
  }

  timeline(query) {
    return this.reports.timeline(query);
  }

  audit(query = {}) {
    shape(query, [], ['after', 'limit']);
    return this.db.audit(query.after, query.limit);
  }

  verify() {
    return reconcile(this.db, this.authority, this.identity);
  }
}
