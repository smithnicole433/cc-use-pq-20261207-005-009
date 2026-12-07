import assert from 'node:assert/strict';
import test from 'node:test';
import { authorized, connect, grant, issue, NOW, offer, pair, prepare } from './fixture.js';

test('对端公钥预先登记，重复登记幂等，异钥不覆盖', (t) => {
  const { lab, hospital, endpoints } = pair(t);
  const peer = lab.connect(hospital.card());
  assert.equal(peer.institution, 'hospital');
  assert.equal(peer.signPublic, undefined);
  assert.equal(peer.fingerprint.length, 64);
  assert.deepEqual(lab.connect(hospital.card()), peer);
  assert.throws(() => lab.connect({ ...hospital.card(), signPublic: endpoints.unknown.signPublic }),
    { code: 'PEER_CONFLICT' });
  assert.throws(() => lab.connect({ ...hospital.card(), institution: 'alias' }), { code: 'PEER_CONFLICT' });
  assert.throws(() => lab.connect(lab.card()), { code: 'ROUTE' });
  assert.deepEqual(lab.peers(), [peer]);
  assert.equal(lab.audit().length, 2);
});

test('许可绑定来往方向、病例和用途，重复登记不能改额度', (t) => {
  const env = pair(t);
  connect(env);
  const { lab } = env;
  const first = lab.grant(grant());
  assert.equal(first.allowance, 4);
  assert.deepEqual(lab.grant(grant()), first);
  assert.throws(() => lab.grant(grant({ allowance: 8 })), { code: 'GRANT_CONFLICT' });
  assert.throws(() => lab.grant(grant({ id: 'wrong', purpose: 'other' })), { code: 'FORMAT' });
  assert.throws(() => lab.grant(grant({ id: 'wrong', starts: NOW + 10000, ends: NOW + 1 })), { code: 'FORMAT' });
  assert.throws(() => lab.grant(grant({ id: 'wrong', peer: 'stranger' })), { code: 'UNKNOWN_PEER' });
  assert.deepEqual(lab.grants({ peer: 'hospital' }), [first]);
});

test('报告修订要求预期版本，病例范围不会随修订更换', (t) => {
  const { lab } = pair(t);
  const first = issue(lab);
  assert.equal(first.version, 1);
  assert.equal(first.previous, null);
  assert.throws(() => issue(lab), { code: 'VERSION_CONFLICT' });
  assert.throws(() => issue(lab, 1, { subject: 'different' }), { code: 'REPORT_SCOPE' });
  assert.throws(() => issue(lab, 1, { content: { kind: 'synthetic-lab-summary', summary: '' } }), { code: 'FORMAT' });
  const second = issue(lab, 1);
  assert.equal(second.previous, first.digest);
  assert.equal(second.version, 2);
  assert.deepEqual(lab.timeline({ referral: first.referral }).map((entry) => entry.version), [1, 2]);
  assert.equal(lab.verify().issuedVersions, 2);
});

test('错误范围不可生成密封件，重复准备同一版本不重复使用额度', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  const { lab } = env;
  issue(lab, 0, { report: 'different', subject: 'wrong-case' });
  assert.throws(() => prepare(lab, 1, { report: 'different' }), { code: 'GRANT_SCOPE' });
  assert.equal(lab.grants()[0].used, 0);
  issue(lab);
  const created = prepare(lab);
  assert.equal(created.state, 'READY');
  assert.equal(created.packet, undefined);
  assert.deepEqual(prepare(lab), created);
  assert.equal(lab.grants()[0].used, 1);
  issue(lab, 1);
  assert.throws(() => prepare(lab, 2), { code: 'GRANT_LIMIT' });
  assert.equal(lab.outgoing().length, 1);
});

test('许可未生效时拒绝准备，到期时停止尚未完成的送件', (t) => {
  const env = pair(t);
  authorized(env, { starts: NOW + 1000, ends: NOW + 2000 });
  const { lab } = env;
  issue(lab);
  assert.throws(() => prepare(lab), { code: 'GRANT_WINDOW' });
  env.advance(1000);
  const prepared = prepare(lab);
  assert.equal(prepared.expires, NOW + 2000);
  env.advance(1000);
  const expired = offer(lab, prepared.message);
  assert.equal(expired.stopReason, 'EXPIRED');
  assert.equal(expired.state, 'STOPPED');
  assert.equal(expired.packet, undefined);
  assert.equal(expired.offerCount, 0);
});

test('本地撤回停止发出未取件，旧许可和审计记录可解释', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab } = env;
  issue(lab);
  const first = prepare(lab);
  const withdrawn = lab.withdraw({ id: 'permission', direction: 'out', reason: '授权方关闭请求' });
  assert.equal(withdrawn.stopped, 1);
  assert.equal(withdrawn.grant.used, 1);
  const stopped = offer(lab, first.message);
  assert.equal(stopped.stopReason, 'GRANT_WITHDRAWN');
  assert.equal(stopped.offerCount, 0);
  assert.equal(stopped.packet, undefined);
  assert.throws(() => lab.withdraw({ id: 'permission', direction: 'out', reason: '不同理由' }),
    { code: 'GRANT_CONFLICT' });
  assert.equal(lab.verify().send.stopped, 1);
});

test('停用对端同时停止其待送件，不影响其他对端登记', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, endpoints } = env;
  lab.connect({ institution: endpoints.unknown.institution,
    signPublic: endpoints.unknown.signPublic, boxPublic: endpoints.unknown.boxPublic });
  issue(lab);
  const first = prepare(lab);
  const disabled = lab.disable({ institution: 'hospital', reason: '暂停此通道' });
  assert.equal(disabled.stopped, 1);
  assert.equal(offer(lab, first.message).stopReason, 'PEER_DISABLED');
  issue(lab, 1);
  assert.throws(() => prepare(lab, 2), { code: 'PEER_DISABLED' });
  assert.equal(lab.peers().find((peer) => peer.institution === 'other-hospital').disabled, null);
});
