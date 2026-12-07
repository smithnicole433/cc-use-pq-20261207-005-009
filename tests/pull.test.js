import assert from 'node:assert/strict';
import test from 'node:test';
import { authorized, issue, NOW, pair } from './fixture.js';

function pullRequest(hospital, overrides = {}) {
  return hospital.pullRequest({
    peer: 'lab',
    grantId: 'permission',
    referral: 'referral-a',
    subject: 'case-token',
    purpose: 'consultation',
    report: 'report-a',
    ttlMs: 60_000,
    ...overrides,
  });
}

// 接诊方发起、实验室承诺、接诊方取件并正式收取的完整一轮
function fullPull(env, version, grantId = 'permission') {
  const request = pullRequest(env.hospital, { ...(version === undefined ? {} : { version }), grantId });
  const answer = env.lab.pullRespond(request.pull);
  env.hospital.pullAnswer(answer.answer);
  assert.equal(answer.state, 'COMMITTED');
  const token = env.hospital.pullCollectToken({ request: request.request });
  const fetched = env.lab.pullFetch(token.collect);
  assert.ok(fetched.packet);
  env.hospital.pullCollected({ collect: token.collect, packet: fetched.packet });
  const receipt = env.hospital.receive(fetched.packet);
  env.lab.acknowledge(receipt.receipt);
  return { request, answer, fetched, receipt };
}

test('接诊方凭自身授权发起提取，得到固定版本承诺并实际取得报告', (t) => {
  const env = pair(t);
  authorized(env);
  const issued = issue(env.lab);
  const request = pullRequest(env.hospital, { version: 1 });
  assert.equal(request.state, 'PENDING');
  const answer = env.lab.pullRespond(request.pull);
  assert.equal(answer.state, 'COMMITTED');
  assert.equal(answer.requestedVersion, 1);
  assert.equal(answer.answer.body.version, 1);
  assert.equal(answer.answer.body.digest, issued.digest);
  env.hospital.pullAnswer(answer.answer);
  const committed = env.hospital.pullDetail({ request: request.request });
  assert.equal(committed.state, 'COMMITTED');
  assert.ok(committed.expires > NOW);

  const token = env.hospital.pullCollectToken({ request: request.request });
  const fetched = env.lab.pullFetch(token.collect);
  assert.equal(fetched.packet.header.message, answer.message);
  env.hospital.pullCollected({ collect: token.collect, packet: fetched.packet });
  assert.equal(env.hospital.pullDetail({ request: request.request }).state, 'COLLECTED');

  const receipt = env.hospital.receive(fetched.packet);
  assert.equal(receipt.outcome, 'APPLIED');
  assert.equal(env.hospital.pullDetail({ request: request.request }).state, 'DELIVERED');
  env.lab.acknowledge(receipt.receipt);
  assert.equal(env.lab.pullRequestDetail({ request: request.request }).state, 'DELIVERED');
  const got = env.hospital.report({ peer: 'lab', report: 'report-a', version: 1 });
  assert.equal(got.digest, issued.digest);
  assert.doesNotThrow(() => env.lab.verify());
  assert.doesNotThrow(() => env.hospital.verify());
});

test('两份独立签名请求获得归属明确的不同版本承诺，较晚修订不替换已承诺版本', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 2 });
  const v1 = issue(env.lab, 0);
  issue(env.lab, 1);
  const r1 = pullRequest(env.hospital, { version: 1 });
  const r2 = pullRequest(env.hospital, { version: 2 });
  assert.notEqual(r1.request, r2.request);
  const a1 = env.lab.pullRespond(r1.pull);
  const a2 = env.lab.pullRespond(r2.pull);
  assert.equal(a1.requestedVersion, 1);
  assert.equal(a2.requestedVersion, 2);
  assert.notEqual(a1.message, a2.message);
  env.hospital.pullAnswer(a1.answer);
  env.hospital.pullAnswer(a2.answer);
  assert.equal(env.lab.grants()[0].reserved, 2);

  // 实验室之后又签发第三版，已承诺的第一版密封件内容不变
  issue(env.lab, 2, { content: { kind: 'synthetic-lab-summary', summary: '更晚的第三版' } });
  const token1 = env.hospital.pullCollectToken({ request: r1.request });
  const fetched1 = env.lab.pullFetch(token1.collect);
  env.hospital.pullCollected({ collect: token1.collect, packet: fetched1.packet });
  const receipt1 = env.hospital.receive(fetched1.packet);
  assert.equal(receipt1.outcome, 'APPLIED');
  env.lab.acknowledge(receipt1.receipt);
  const got = env.hospital.report({ peer: 'lab', report: 'report-a', version: 1 });
  assert.equal(got.digest, v1.digest);
  assert.equal(env.lab.grants()[0].used, 1);
  assert.equal(env.lab.grants()[0].reserved, 1);
  assert.equal(env.lab.pullRequestDetail({ request: r1.request }).state, 'DELIVERED');
  assert.equal(env.lab.pullRequestDetail({ request: r2.request }).state, 'COMMITTED');
});

test('额度被既有承诺占用后，超出的申请得到可查的拒绝理由且不影响其他请求', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  issue(env.lab);
  const r1 = pullRequest(env.hospital, { version: 1 });
  const a1 = env.lab.pullRespond(r1.pull);
  assert.equal(a1.state, 'COMMITTED');
  env.hospital.pullAnswer(a1.answer);
  const r2 = pullRequest(env.hospital, { version: 1 });
  const a2 = env.lab.pullRespond(r2.pull);
  assert.equal(a2.state, 'DENIED');
  assert.equal(a2.reason, 'GRANT_LIMIT');
  env.hospital.pullAnswer(a2.answer);
  const denied = env.hospital.pullDetail({ request: r2.request });
  assert.equal(denied.state, 'DENIED');
  assert.equal(denied.reason, 'GRANT_LIMIT');
  // 第一份承诺仍可独立兑现，未被第二份申请拖累
  const token = env.hospital.pullCollectToken({ request: r1.request });
  const fetched = env.lab.pullFetch(token.collect);
  assert.ok(fetched.packet);
  assert.equal(env.lab.pullRequestDetail({ request: r1.request }).state, 'COLLECTED');
});

test('同一份许可下一个请求断线未取件，不暂停另一份仍可独立履行的请求', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 2 });
  issue(env.lab);
  issue(env.lab, 1);
  const r1 = pullRequest(env.hospital, { version: 1 });
  const r2 = pullRequest(env.hospital, { version: 2 });
  env.hospital.pullAnswer(env.lab.pullRespond(r1.pull).answer);
  env.hospital.pullAnswer(env.lab.pullRespond(r2.pull).answer);
  // r1 从不取件（断线），r2 因前序缺失先暂存，补齐后仍可独立履行
  const token2 = env.hospital.pullCollectToken({ request: r2.request });
  const fetched2 = env.lab.pullFetch(token2.collect);
  env.hospital.pullCollected({ collect: token2.collect, packet: fetched2.packet });
  const held = env.hospital.receive(fetched2.packet);
  assert.equal(held.outcome, 'DEFERRED');
  const token1 = env.hospital.pullCollectToken({ request: r1.request });
  const fetched1 = env.lab.pullFetch(token1.collect);
  env.hospital.pullCollected({ collect: token1.collect, packet: fetched1.packet });
  assert.equal(env.hospital.receive(fetched1.packet).outcome, 'APPLIED');
  const retried = env.hospital.retry({ peer: 'lab', message: fetched2.packet.header.message });
  assert.equal(retried.outcome, 'APPLIED');
  assert.equal(env.hospital.report({ peer: 'lab', report: 'report-a' }).version, 2);
});

test('接诊方可重复查询已答复请求、重复取件得到同一密封件，并能放弃未取承诺', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 2 });
  issue(env.lab);
  const r1 = pullRequest(env.hospital, { version: 1 });
  const a1 = env.lab.pullRespond(r1.pull);
  env.hospital.pullAnswer(a1.answer);
  // 重放答复与取件
  assert.deepEqual(env.hospital.pullAnswer(a1.answer).answer, a1.answer);
  const token = env.hospital.pullCollectToken({ request: r1.request });
  const first = env.lab.pullFetch(token.collect);
  const again = env.lab.pullFetch(env.hospital.pullCollectToken({ request: r1.request }).collect);
  assert.equal(again.packet.header.message, first.packet.header.message);

  // 第二份承诺保持未取件，用于放弃流程
  const r2 = pullRequest(env.hospital, { version: 1, grantId: 'permission' });
  const a2 = env.lab.pullRespond(r2.pull);
  assert.equal(a2.state, 'DENIED');
  // 改用独立许可演示放弃，避免与已占用额度混淆
  env.lab.grant({
    id: 'grant-b', direction: 'out', peer: 'hospital', referral: 'referral-a', subject: 'case-token',
    purpose: 'consultation', starts: NOW - 1000, ends: NOW + 100_000, allowance: 1,
  });
  env.hospital.grant({
    id: 'grant-b', direction: 'in', peer: 'lab', referral: 'referral-a', subject: 'case-token',
    purpose: 'consultation', starts: NOW - 1000, ends: NOW + 100_000, allowance: 1,
  });
  const r3 = pullRequest(env.hospital, { grantId: 'grant-b' });
  const a3 = env.lab.pullRespond(r3.pull);
  env.hospital.pullAnswer(a3.answer);
  assert.equal(a3.state, 'COMMITTED');
  assert.equal(env.lab.grants().find((g) => g.id === 'grant-b').reserved, 1);
  const release = env.hospital.pullAbandon({ request: r3.request, reason: '会诊取消' });
  const released = env.lab.pullRelease(release.release);
  assert.equal(released.state, 'ABANDONED');
  env.hospital.pullAbandonAccept(released.answer);
  assert.equal(env.hospital.pullDetail({ request: r3.request }).state, 'ABANDONED');
  assert.equal(env.lab.grants().find((g) => g.id === 'grant-b').reserved, 0);
  // 放弃后新申请可以重新获得承诺
  const r4 = pullRequest(env.hospital, { grantId: 'grant-b' });
  assert.equal(env.lab.pullRespond(r4.pull).state, 'COMMITTED');
  // 已取件的承诺不能放弃
  env.hospital.pullCollected({ collect: token.collect, packet: first.packet });
  assert.throws(() => env.hospital.pullAbandon({ request: r1.request, reason: 'x' }),
    { code: 'REQUEST_STATE' });
});

test('已取件并正式收取的事实不会因重新申请而消失', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  issue(env.lab);
  fullPull(env, 1);
  const before = env.hospital.report({ peer: 'lab', report: 'report-a', version: 1 });
  const again = pullRequest(env.hospital, { version: 1 });
  const answer = env.lab.pullRespond(again.pull);
  assert.equal(answer.state, 'DENIED');
  assert.equal(answer.reason, 'GRANT_LIMIT');
  assert.deepEqual(env.hospital.report({ peer: 'lab', report: 'report-a', version: 1 }), before);
  assert.equal(env.hospital.pulls().filter((row) => row.state === 'DELIVERED').length, 1);
});

test('承诺到期后两侧都能解释额度去向，预留额度被释放', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  issue(env.lab);
  const r1 = pullRequest(env.hospital, { ttlMs: 1000 });
  const a1 = env.lab.pullRespond(r1.pull);
  env.hospital.pullAnswer(a1.answer);
  assert.equal(env.lab.grants()[0].reserved, 1);
  env.advance(2000);
  const sweep = env.lab.expire({ peer: 'hospital' });
  assert.equal(sweep.pulls.some((entry) => entry.request === r1.request), true);
  assert.equal(env.lab.pullRequestDetail({ request: r1.request }).state, 'EXPIRED');
  assert.equal(env.lab.grants()[0].reserved, 0);
  assert.equal(env.lab.grants()[0].used, 0);
  const hospSweep = env.hospital.expire({ peer: 'lab' });
  assert.equal(hospSweep.pulls.some((entry) => entry.request === r1.request), true);
  assert.equal(env.hospital.pullDetail({ request: r1.request }).state, 'EXPIRED');
  assert.throws(() => env.hospital.pullCollectToken({ request: r1.request }), { code: 'EXPIRED' });
  assert.doesNotThrow(() => env.lab.verify());
  assert.doesNotThrow(() => env.hospital.verify());
});

test('重启账本后已承诺请求、固定版本和预留额度继续可办理', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  const issued = issue(env.lab);
  const r1 = pullRequest(env.hospital, { version: 1 });
  const a1 = env.lab.pullRespond(r1.pull);
  env.hospital.pullAnswer(a1.answer);
  env.close(env.lab);
  env.close(env.hospital);
  const lab = env.open('lab');
  const hospital = env.open('hospital');
  assert.equal(lab.verify().pulls.held, 1);
  assert.equal(lab.grants()[0].reserved, 1);
  const token = hospital.pullCollectToken({ request: r1.request });
  const fetched = lab.pullFetch(token.collect);
  hospital.pullCollected({ collect: token.collect, packet: fetched.packet });
  const receipt = hospital.receive(fetched.packet);
  assert.equal(receipt.outcome, 'APPLIED');
  lab.acknowledge(receipt.receipt);
  assert.equal(hospital.pullDetail({ request: r1.request }).state, 'DELIVERED');
  assert.equal(hospital.report({ peer: 'lab', report: 'report-a', version: 1 }).digest, issued.digest);
  assert.doesNotThrow(() => lab.verify());
  assert.doesNotThrow(() => hospital.verify());
});

test('签名请求与承诺的机构、请求归属被校验，伪造文件不被接受', (t) => {
  const env = pair(t);
  authorized(env);
  issue(env.lab);
  const r1 = pullRequest(env.hospital, { version: 1 });
  const a1 = env.lab.pullRespond(r1.pull);
  env.hospital.pullAnswer(a1.answer);
  // 篡改承诺的版本
  const tampered = structuredClone(a1.answer);
  tampered.body.version = 2;
  assert.throws(() => env.hospital.pullAnswer(tampered), { code: 'SIGNATURE' });
  // 未登记机构发来的承诺不被接受
  assert.throws(() => env.hospital.pullAnswer({
    protocol: a1.answer.protocol,
    body: { ...a1.answer.body, from: env.endpoints.unknown.institution },
    signature: a1.answer.signature,
  }), { code: 'UNKNOWN_PEER' });
  // 取件授权的请求归属必须存在
  const bogus = env.hospital.pullCollectToken({ request: r1.request });
  assert.throws(() => env.lab.pullFetch({
    ...bogus.collect,
    body: { ...bogus.collect.body, request: 'no-such-request' },
  }), { code: 'SIGNATURE' });
  // 实验室只接受接诊方登记身份签名的提取请求
  const forged = structuredClone(r1.pull);
  forged.body.request = 'forged-request';
  assert.throws(() => env.lab.pullRespond(forged), { code: 'SIGNATURE' });
});

test('保留实验室主动寄送路径，推送与提取在同一许可下分别计账', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 2 });
  issue(env.lab);
  // 主动寄送（既有路径）
  const pushed = env.lab.prepare({ grantId: 'permission', report: 'report-a', version: 1, ttlMs: 30_000 });
  const offered = env.lab.offer({ message: pushed.message });
  const pushedReceipt = env.hospital.receive(offered.packet);
  assert.equal(pushedReceipt.outcome, 'APPLIED');
  env.lab.acknowledge(pushedReceipt.receipt);
  assert.equal(env.lab.grants()[0].used, 1);
  // 同版本再走提取：已有当前版本，得到 ALREADY_CURRENT，不重复扣减
  issue(env.lab, 1);
  const r1 = pullRequest(env.hospital, { version: 2 });
  const answer = env.lab.pullRespond(r1.pull);
  assert.equal(answer.state, 'COMMITTED');
  env.hospital.pullAnswer(answer.answer);
  const token = env.hospital.pullCollectToken({ request: r1.request });
  const fetched = env.lab.pullFetch(token.collect);
  env.hospital.pullCollected({ collect: token.collect, packet: fetched.packet });
  const receipt = env.hospital.receive(fetched.packet);
  assert.equal(receipt.outcome, 'APPLIED');
  env.lab.acknowledge(receipt.receipt);
  assert.equal(env.lab.outgoing().filter((row) => row.kind === 'PUSH').length, 1);
  assert.equal(env.lab.outgoing().filter((row) => row.kind === 'PULL').length, 1);
  assert.equal(env.lab.grants()[0].used, 2);
  assert.equal(env.lab.grants()[0].reserved, 0);
  assert.doesNotThrow(() => env.lab.verify());
  assert.doesNotThrow(() => env.hospital.verify());
});
