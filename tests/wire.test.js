import assert from 'node:assert/strict';
import test from 'node:test';
import {
  base64, canonical, checkReceipt, closeReceipt, envelopeRoute, hash, newIdentity, openEnvelope,
  publicCard, seal, validateIdentity,
} from '../exchange/wire.js';
import { NOW } from './fixture.js';

function parties() {
  const from = newIdentity('lab');
  const to = newIdentity('hospital');
  return {
    from,
    to,
    packet: (payload, message = 'packet-1') => seal({
      payload, message, expires: NOW + 500, now: NOW, from, to: publicCard(to),
    }),
  };
}

test('规范化签名不依赖 JSON 字段插入顺序', () => {
  const first = { b: 1, a: ['合成', { c: false, b: null }] };
  const second = { a: ['合成', { b: null, c: false }], b: 1 };
  assert.equal(canonical(first), canonical(second));
  assert.equal(hash(first), hash(second));
  assert.notEqual(hash(first), hash({ ...second, b: 2 }));
  assert.throws(() => canonical({ x: undefined }), { code: 'FORMAT' });
  assert.throws(() => canonical([, 1]), { code: 'FORMAT' });
});

test('密封件仅暴露通信路由，不暴露病例内容，且每次密封使用临时材料', () => {
  const { from, to, packet } = parties();
  const plaintext = { subject: 'test-patient-token', report: 'clinical-text-private' };
  const first = packet(plaintext);
  const second = packet(plaintext);
  assert.equal(envelopeRoute(first).from, 'lab');
  assert.equal(envelopeRoute(first).to, 'hospital');
  assert.equal(JSON.stringify(first).includes(plaintext.subject), false);
  assert.equal(JSON.stringify(first).includes(plaintext.report), false);
  assert.notEqual(first.header.ephemeral, second.header.ephemeral);
  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.deepEqual(openEnvelope(first, to, publicCard(from)), plaintext);
  assert.deepEqual(openEnvelope(second, to, publicCard(from)), plaintext);
});

test('密封路由、期限和密文均受来源签名约束', () => {
  const { from, to, packet } = parties();
  const original = packet({ summary: '示例结论' });
  const altered = structuredClone(original);
  altered.header.expires++;
  assert.throws(() => openEnvelope(altered, to, publicCard(from)), { code: 'SIGNATURE' });
  const alteredBody = structuredClone(original);
  const data = Buffer.from(alteredBody.ciphertext, 'base64');
  data[0] ^= 1;
  alteredBody.ciphertext = data.toString('base64');
  assert.throws(() => openEnvelope(alteredBody, to, publicCard(from)), { code: 'SIGNATURE' });
  const alteredRecipient = structuredClone(original);
  alteredRecipient.header.to = 'other';
  assert.throws(() => openEnvelope(alteredRecipient, to, publicCard(from)), { code: 'ROUTE' });
});

test('同机构标签但不同密钥的材料无法打开或冒充签名者', () => {
  const { from, to, packet } = parties();
  const original = packet({ value: 'example' });
  const mismatchedBox = newIdentity(to.institution);
  const mismatchedSigner = newIdentity(from.institution);
  assert.throws(() => openEnvelope(original, mismatchedBox, publicCard(from)), { code: 'SEALED_DATA' });
  assert.throws(() => openEnvelope(original, to, publicCard(mismatchedSigner)), { code: 'SIGNATURE' });
  assert.throws(() => validateIdentity({ ...to, signPrivate: mismatchedBox.signPrivate }), { code: 'KEY' });
});

test('回执确认对象由接收方签名绑定，格式和范围均可回查', () => {
  const { from, to, packet } = parties();
  const original = packet({ subject: 'synthetic' });
  const receipt = closeReceipt(original, { outcome: 'DEFERRED', reason: 'PREDECESSOR_MISSING' }, to, NOW);
  const body = checkReceipt(receipt, publicCard(to), from);
  assert.equal(body.packetHash, hash(original));
  assert.equal(body.message, original.header.message);
  assert.equal(body.to, from.institution);
  assert.equal(body.outcome, 'DEFERRED');
  assert.throws(() => checkReceipt({ ...receipt, body: { ...body, outcome: 'APPLIED' } }, publicCard(to), from),
    { code: 'SIGNATURE' });
  assert.throws(() => checkReceipt(receipt, publicCard(to), to), { code: 'ROUTE' });
});

test('大小和规范编码校验避免对同一字节使用多个表示', () => {
  const { packet } = parties();
  assert.equal(base64('YQ==', 1).toString(), 'a');
  assert.throws(() => base64('YQ', 1), { code: 'FORMAT' });
  assert.throws(() => base64('YR==', 1), { code: 'FORMAT' });
  assert.throws(() => packet({ payload: 'x'.repeat(66_000) }), { code: 'FORMAT' });
  const original = packet({ value: 'example' });
  assert.throws(() => envelopeRoute({ ...original, protocol: 'other' }), { code: 'FORMAT' });
  assert.throws(() => envelopeRoute({ ...original, header: { ...original.header, extra: 1 } }), { code: 'FORMAT' });
});
