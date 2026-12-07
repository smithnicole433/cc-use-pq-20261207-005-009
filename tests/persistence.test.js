import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';
import { authorized, issue, NOW, offer, pair, prepare } from './fixture.js';

test('数据库绑定机构及公钥，不能为同名新身份重开旧账本', (t) => {
  const env = pair(t);
  const path = join(env.directory, 'lab.sqlite');
  assert.throws(() => new ExchangeDesk(path, env.endpoints.hospital), { code: 'ROUTE' });
  assert.throws(() => new ExchangeDesk(path, newIdentity('lab')), { code: 'KEY' });
  assert.equal(env.open('lab').card().signPublic, env.lab.card().signPublic);
});

test('业务事务失败后不会用掉额度、签发部分报告或推进审计', (t) => {
  const env = pair(t);
  authorized(env);
  issue(env.lab);
  const before = env.lab.verify().audit;
  assert.throws(() => prepare(env.lab, 2), { code: 'UNKNOWN_REPORT' });
  assert.throws(() => issue(env.lab, 1, { subject: 'wrong' }), { code: 'REPORT_SCOPE' });
  assert.equal(env.lab.grants()[0].used, 0);
  assert.equal(env.lab.outgoing().length, 0);
  assert.equal(env.lab.timeline({ referral: 'referral-a' }).length, 1);
  assert.deepEqual(env.lab.verify().audit, before);
});

test('两条数据库连接的连续写入不会重复扣减单次准备额度', (t) => {
  const env = pair(t);
  authorized(env, { allowance: 1 });
  issue(env.lab);
  const another = env.open('lab');
  const first = prepare(env.lab);
  assert.deepEqual(prepare(another), first);
  assert.equal(env.lab.grants()[0].used, 1);
  assert.equal(another.verify().send.outgoing, 1);
  const taken = offer(another, first.message);
  assert.equal(taken.offerCount, 1);
  assert.equal(offer(env.lab, first.message).offerCount, 2);
});

test('已领取未回签的数据和审计在关闭重开后保持，时钟回退不提交', (t) => {
  const env = pair(t);
  authorized(env);
  issue(env.lab);
  const prepared = prepare(env.lab);
  env.advance(100);
  const first = offer(env.lab, prepared.message);
  const before = env.lab.verify().audit;
  const slow = env.open('lab', () => NOW);
  assert.throws(() => offer(slow, prepared.message), { code: 'CLOCK' });
  assert.deepEqual(slow.verify().audit, before);
  env.close(slow);
  env.close(env.lab);
  const restarted = env.open('lab');
  const second = offer(restarted, prepared.message);
  assert.deepEqual(second.packet, first.packet);
  assert.equal(second.offerCount, 2);
});

test('完整性核对发现篡改的报告内容或许可计数，保留故障数据供查证', (t) => {
  const env = pair(t);
  authorized(env);
  issue(env.lab);
  const sent = offer(env.lab, prepare(env.lab).message);
  env.hospital.receive(sent.packet);
  assert.equal(env.hospital.verify().receivedVersions, 1);
  const path = join(env.directory, 'hospital.sqlite');
  const raw = new DatabaseSync(path);
  try {
    raw.exec('UPDATE grants SET used=0;');
    assert.throws(() => env.hospital.verify(), { code: 'INTEGRITY' });
    raw.exec("UPDATE grants SET used=1; UPDATE received_reports SET content='{}';");
    assert.throws(() => env.hospital.report({ peer: 'lab', report: 'report-a' }), { code: 'INTEGRITY' });
    assert.throws(() => env.hospital.verify(), { code: 'INTEGRITY' });
    assert.equal(raw.prepare('SELECT content FROM received_reports').get().content, '{}');
  } finally {
    raw.close();
  }
});

test('审计链校验定位历史摘要变更，分页保留稳定序号', (t) => {
  const env = pair(t);
  authorized(env);
  issue(env.lab);
  prepare(env.lab);
  const all = env.lab.audit();
  assert.equal(all.length, 4);
  assert.deepEqual(env.lab.audit({ after: 1, limit: 2 }), all.slice(1, 3));
  assert.equal(all.at(-1).entry_hash, env.lab.verify().audit.head);
  const raw = new DatabaseSync(join(env.directory, 'lab.sqlite'));
  try {
    raw.exec("UPDATE audit SET action='edited' WHERE number=2");
    assert.throws(() => env.lab.verify(), { code: 'AUDIT' });
  } finally {
    raw.close();
  }
});

function cli(args, input) {
  return spawnSync(process.execPath, ['--no-warnings', 'bin/desk.js', ...args], { encoding: 'utf8', input });
}

test('旧版账本在打开时迁移到含预留额度与提取请求的结构并保留数据', (t) => {
  const env = pair(t);
  authorized(env);
  issue(env.lab);
  env.lab.prepare({ grantId: 'permission', report: 'report-a', version: 1, ttlMs: 30_000 });
  const path = join(env.directory, 'lab.sqlite');
  env.close(env.lab);
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE settings SET value='1' WHERE name='version'");
  raw.exec('ALTER TABLE outgoing RENAME TO outgoing_legacy');
  raw.exec(`CREATE TABLE outgoing (
    message TEXT PRIMARY KEY, peer TEXT NOT NULL, grant_id TEXT NOT NULL, report TEXT NOT NULL,
    version INTEGER NOT NULL, packet TEXT NOT NULL, packet_hash TEXT NOT NULL, created INTEGER NOT NULL,
    expires INTEGER NOT NULL, state TEXT NOT NULL, offer_count INTEGER NOT NULL DEFAULT 0,
    offered_at INTEGER, receipt TEXT, receipt_at INTEGER, stop_reason TEXT,
    UNIQUE(grant_id, report, version)) STRICT`);
  raw.exec(`INSERT INTO outgoing SELECT message,peer,grant_id,report,version,packet,packet_hash,created,
    expires,state,offer_count,offered_at,receipt,receipt_at,stop_reason FROM outgoing_legacy`);
  raw.exec('DROP TABLE outgoing_legacy');
  raw.close();
  const migrated = env.open('lab');
  assert.equal(migrated.verify().send.outgoing, 1);
  assert.equal(migrated.grants()[0].reserved, 0);
  assert.equal(migrated.outgoing()[0].kind, 'PUSH');
  assert.doesNotThrow(() => migrated.verify());
});

test('命令行生成受限身份文件、读取本地请求并拒绝权限扩大', (t) => {
  const env = pair(t);
  const identity = join(env.directory, 'new-hospital.json');
  const db = join(env.directory, 'new-hospital.sqlite');
  const result = cli(['identity-new', 'another-hospital', identity]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).signPrivate, undefined);
  assert.equal(statSync(identity).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(identity)).institution, 'another-hospital');
  assert.equal(cli(['identity-new', 'replace', identity]).status, 1);
  const args = ['--db', db, '--identity', identity];
  const established = cli([...args, 'peer-add', '-'], JSON.stringify(env.lab.card()));
  assert.equal(established.status, 0, established.stderr);
  assert.equal(JSON.parse(established.stdout).institution, 'lab');
  assert.equal(statSync(db).mode & 0o777, 0o600);
  const verified = cli([...args, 'verify']);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).audit.events, 1);
  chmodSync(identity, 0o644);
  const denied = cli([...args, 'verify']);
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stderr).code, 'KEY');
  assert.ok(existsSync(db));
});
