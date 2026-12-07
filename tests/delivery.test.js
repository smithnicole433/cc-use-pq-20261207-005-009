import assert from 'node:assert/strict';
import test from 'node:test';
import { closeReceipt, publicCard, seal } from '../exchange/wire.js';
import { authorized, connect, grant, issue, NOW, offer, pair, prepare } from './fixture.js';

function sendFirst(env, local = {}) {
  issue(env.lab, 0, local);
  const prepared = prepare(env.lab, 1, { report: local.report ?? 'report-a' });
  return offer(env.lab, prepared.message);
}

test('乱序补充报告经重新打开后的重审完成，接收与回执各只进一次', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  issue(lab);
  issue(lab, 1);
  const first = prepare(lab, 1);
  const second = prepare(lab, 2);
  const offeredSecond = offer(lab, second.message);
  const pending = hospital.receive(offeredSecond.packet);
  assert.equal(pending.reason, 'PREDECESSOR_MISSING');
  assert.equal(hospital.grants()[0].used, 0);
  assert.equal(hospital.incoming({ deferred: true }).length, 1);
  assert.equal(lab.acknowledge(pending.receipt).state, 'DEFERRED');
  assert.deepEqual(offer(lab, second.message).packet, offeredSecond.packet);
  assert.throws(() => hospital.report({ peer: 'lab', report: 'report-a' }), { code: 'UNKNOWN_REPORT' });
  env.close(hospital);
  env.advance();
  const restarted = env.open('hospital');
  const receivedFirst = restarted.receive(offer(lab, first.message).packet);
  assert.equal(receivedFirst.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(receivedFirst.receipt).state, 'DELIVERED');
  const receivedSecond = restarted.retry({ peer: 'lab', message: second.message });
  assert.equal(receivedSecond.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(receivedSecond.receipt).state, 'DELIVERED');
  assert.equal(lab.acknowledge(pending.receipt).state, 'DELIVERED');
  assert.deepEqual(restarted.receive(offeredSecond.packet).receipt, receivedSecond.receipt);
  assert.equal(restarted.report({ peer: 'lab', report: 'report-a' }).version, 2);
  assert.equal(restarted.report({ peer: 'lab', report: 'report-a', version: 1 }).version, 1);
  assert.equal(restarted.grants()[0].used, 2);
  assert.equal(restarted.verify().receive.applied, 2);
  assert.equal(lab.verify().send.delivered, 2);
});

test('接收方未登记许可时仅保留待重审密文，补齐自己的许可后才能收取', (t) => {
  const env = pair(t);
  connect(env);
  const { lab, hospital } = env;
  lab.grant(grant());
  const { packet } = sendFirst(env);
  const held = hospital.receive(packet);
  assert.equal(held.reason, 'UNKNOWN_GRANT');
  assert.equal(hospital.incoming()[0].packet, undefined);
  assert.equal(hospital.verify().receivedVersions, 0);
  hospital.grant(grant({ direction: 'in', peer: 'lab' }));
  env.advance();
  const accepted = hospital.retry({ peer: 'lab', message: held.message });
  assert.equal(accepted.outcome, 'APPLIED');
  assert.equal(lab.acknowledge(accepted.receipt).state, 'DELIVERED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).sourceMessage, held.message);
  assert.equal(hospital.incoming({ deferred: true }).length, 0);
});

test('接收方本地用途不同会终局拒绝且不泄露正文', (t) => {
  const env = pair(t);
  authorized(env, {}, { purpose: 'continuity' });
  const { packet } = sendFirst(env);
  const result = env.hospital.receive(packet);
  assert.equal(result.outcome, 'REJECTED');
  assert.equal(result.reason, 'GRANT_SCOPE');
  assert.equal(JSON.stringify(result.receipt).includes('case-token'), false);
  assert.equal(env.hospital.timeline({ referral: 'referral-a', peer: 'lab' }).length, 0);
  assert.equal(env.hospital.grants()[0].used, 0);
  assert.equal(env.lab.acknowledge(result.receipt).state, 'REJECTED');
});

test('有独立接收许可才能接受，发送侧停发与对端实际收取可以同时成立', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  const first = sendFirst(env);
  const accepted = hospital.receive(first.packet);
  env.advance();
  const result = lab.withdraw({ id: 'permission', direction: 'out', reason: '撤回未来送件' });
  assert.equal(result.stopped, 1);
  const state = lab.outgoingDetail({ message: first.message });
  assert.equal(state.state, 'STOPPED');
  const ack = lab.acknowledge(accepted.receipt);
  assert.equal(ack.state, 'DELIVERED');
  assert.equal(ack.stopReason, 'GRANT_WITHDRAWN');
  assert.deepEqual(lab.acknowledge(accepted.receipt), ack);
  assert.equal(offer(lab, first.message).packet, undefined);
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
});

test('接收许可撤回后禁止新应用，已回签的相同来件仍返回同一凭据', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  const first = sendFirst(env);
  issue(lab, 1);
  const second = offer(lab, prepare(lab, 2).message);
  const prior = hospital.receive(first.packet);
  hospital.withdraw({ id: 'permission', direction: 'in', reason: '本地授权已撤回' });
  assert.deepEqual(hospital.receive(first.packet).receipt, prior.receipt);
  const denied = hospital.receive(second.packet);
  assert.equal(denied.reason, 'GRANT_WITHDRAWN');
  assert.equal(lab.acknowledge(denied.receipt).state, 'REJECTED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).version, 1);
  assert.equal(hospital.grants()[0].used, 1);
});

test('原始密封和重审仍遵守接收时限，合法的旧终局回执不受后到时限影响', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital } = env;
  issue(lab);
  issue(lab, 1);
  const first = offer(lab, prepare(lab, 1, { ttlMs: 100 }).message);
  const second = offer(lab, prepare(lab, 2, { ttlMs: 200 }).message);
  const held = hospital.receive(second.packet);
  assert.equal(held.outcome, 'DEFERRED');
  const initial = hospital.receive(first.packet);
  env.advance(200);
  assert.deepEqual(hospital.receive(first.packet).receipt, initial.receipt);
  const expired = hospital.retry({ peer: 'lab', message: second.message });
  assert.equal(expired.reason, 'EXPIRED');
  assert.equal(expired.outcome, 'REJECTED');
  assert.equal(lab.acknowledge(expired.receipt).state, 'REJECTED');
});

test('接收方只计入正式采用的报告，替代许可重送同一版本不计两次', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  const { lab, hospital } = env;
  const original = sendFirst(env);
  assert.equal(hospital.receive(original.packet).outcome, 'APPLIED');
  lab.grant(grant({ id: 'second-permission' }));
  hospital.grant(grant({ id: 'second-permission', direction: 'in', peer: 'lab' }));
  const renewed = prepare(lab, 1, { grantId: 'second-permission' });
  const duplicate = hospital.receive(offer(lab, renewed.message).packet);
  assert.equal(duplicate.outcome, 'ALREADY_CURRENT');
  assert.equal(lab.acknowledge(duplicate.receipt).state, 'DELIVERED');
  assert.equal(hospital.grants().find((g) => g.id === 'second-permission').used, 0);
  assert.equal(hospital.timeline({ referral: 'referral-a', peer: 'lab' }).length, 1);
});

test('签名方也不能用同一送件标识改写已登记的内容或报告链', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital, endpoints } = env;
  const issued = issue(lab);
  const current = offer(lab, prepare(lab).message);
  hospital.receive(current.packet);
  const { digest, ...original } = issued;
  const make = (message, report) => seal({
    from: endpoints.lab, to: hospital.card(), message,
    now: NOW, expires: NOW + 10_000,
    payload: { grantId: 'permission', purpose: 'consultation', report },
  });
  const equivalent = make(current.message, original);
  assert.throws(() => hospital.receive(equivalent), { code: 'MESSAGE_CONFLICT' });
  const different = { ...original, content: { ...original.content, summary: '不同原件' } };
  const conflict = hospital.receive(make('new-packet', different));
  assert.equal(conflict.reason, 'REPORT_CONFLICT');
  const wrongPrior = { ...original, version: 2, previous: '0'.repeat(64) };
  assert.equal(hospital.receive(make('next-packet', wrongPrior)).reason, 'REPORT_CHAIN');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a' }).digest, digest);
  assert.equal(hospital.grants()[0].used, 1);
});

test('回执必须绑定实际取出的包摘要，终局不能由后续另一个结果覆盖', (t) => {
  const env = pair(t);
  authorized(env);
  const { lab, hospital, endpoints } = env;
  const first = sendFirst(env);
  const receipt = hospital.receive(first.packet).receipt;
  const fabricated = closeReceipt(first.packet, { outcome: 'REJECTED', reason: 'CONFLICT' },
    endpoints.unknown, NOW);
  assert.throws(() => lab.acknowledge(fabricated), { code: 'ROUTE' });
  const wrongDigest = structuredClone(first.packet);
  wrongDigest.header.expires++;
  const mismatched = closeReceipt(wrongDigest, { outcome: 'APPLIED', reason: 'REPORT_ACCEPTED' },
    endpoints.hospital, NOW);
  assert.throws(() => lab.acknowledge(mismatched), { code: 'RECEIPT_MISMATCH' });
  assert.equal(lab.acknowledge(receipt).state, 'DELIVERED');
  const alternative = closeReceipt(first.packet, { outcome: 'REJECTED', reason: 'CONFLICT' },
    endpoints.hospital, NOW + 2);
  assert.throws(() => lab.acknowledge(alternative), { code: 'RECEIPT_CONFLICT' });
  assert.deepEqual(lab.outgoingDetail({ message: first.message }).receipt, receipt);
});

test('本地暂停对端后保留历史回执但拒绝该对端首次到达的来件', (t) => {
  const env = pair(t);
  authorized(env);
  const first = sendFirst(env);
  const prior = env.hospital.receive(first.packet);
  issue(env.lab, 1);
  const later = offer(env.lab, prepare(env.lab, 2).message);
  env.hospital.disable({ institution: 'lab', reason: '通道停用' });
  const denied = env.hospital.receive(later.packet);
  assert.equal(denied.reason, 'PEER_DISABLED');
  assert.deepEqual(env.hospital.receive(first.packet).receipt, prior.receipt);
});

test('到期清理可分批签发待重审密封件终局，并保留尚可用送件', (t) => {
  const env = pair(t);
  connect(env);
  const { lab, hospital } = env;
  lab.grant(grant());
  issue(lab);
  issue(lab, 1);
  issue(lab, 2);
  const first = offer(lab, prepare(lab, 1, { ttlMs: 100 }).message);
  const second = offer(lab, prepare(lab, 2, { ttlMs: 100 }).message);
  const later = prepare(lab, 3, { ttlMs: 400 });
  assert.equal(hospital.receive(first.packet).reason, 'UNKNOWN_GRANT');
  assert.equal(hospital.receive(second.packet).reason, 'UNKNOWN_GRANT');
  env.advance(100);
  const stopFirst = lab.expire({ peer: 'hospital', limit: 1 });
  assert.equal(stopFirst.stopped.length, 1);
  assert.equal(lab.outgoing({ state: 'STOPPED' }).length, 1);
  const closed = hospital.expire({ peer: 'lab', limit: 1 });
  assert.equal(closed.receipts.length, 1);
  assert.equal(closed.receipts[0].reason, 'EXPIRED');
  assert.equal(lab.acknowledge(closed.receipts[0].receipt).state, 'REJECTED');
  assert.equal(hospital.expire().receipts.length, 1);
  assert.deepEqual(hospital.expire().receipts, []);
  assert.equal(hospital.verify().receive.deferred, 0);
  assert.equal(offer(lab, later.message).state, 'OFFERED');
});

test('按转诊和对端查询当前收件与送件状态，不回传报告正文', (t) => {
  const env = pair(t);
  authorized(env);
  const first = sendFirst(env);
  const accepted = env.hospital.receive(first.packet);
  env.lab.acknowledge(accepted.receipt);
  issue(env.lab, 1);
  const second = offer(env.lab, prepare(env.lab, 2).message);
  env.hospital.receive(second.packet);
  const labView = env.lab.referral({ peer: 'hospital', referral: 'referral-a' });
  assert.deepEqual(labView.outgoing.map((e) => e.state), ['DELIVERED', 'OFFERED']);
  const received = env.hospital.referral({ peer: 'lab', referral: 'referral-a' });
  assert.deepEqual(received.current.map((e) => e.version), [2]);
  assert.equal(received.current[0].sourceMessage, second.message);
  assert.equal(received.current[0].content, undefined);
  assert.deepEqual(env.hospital.referral({ peer: 'other', referral: 'referral-a' }).current, []);
  assert.equal(received.permits[0].used, 2);
});
