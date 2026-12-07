import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify,
} from 'node:crypto';

export class DeskError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeskError';
    this.code = code;
  }
}

export function ensure(condition, code, message) {
  if (!condition) {
    throw new DeskError(code, message);
  }
}

export function shape(value, required, optional = []) {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'FORMAT', '需要 JSON 对象');
  ensure(required.every((key) => Object.hasOwn(value, key)), 'FORMAT', '缺少必填字段');
  ensure(Object.keys(value).every((key) => required.includes(key) || optional.includes(key)),
    'FORMAT', '包含不识别的字段');
  return value;
}

export function id(value) {
  ensure(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u.test(value),
    'FORMAT', '标识格式无效');
  return value;
}

export function int(value, min = 0, max = 8_640_000_000_000_000) {
  ensure(Number.isSafeInteger(value) && value >= min && value <= max, 'FORMAT', '整数超出范围');
  return value;
}

export function text(value, max) {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0'),
    'FORMAT', '文本为空或超出上限');
  return value;
}

export function hex(value) {
  ensure(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value), 'FORMAT', '摘要格式无效');
  return value;
}

export function base64(value, min, max = min) {
  ensure(typeof value === 'string' && value.length <= 4 * Math.ceil(max / 3),
    'FORMAT', 'Base64 字段超出上限');
  const bytes = Buffer.from(value, 'base64');
  ensure(bytes.length >= min && bytes.length <= max && bytes.toString('base64') === value,
    'FORMAT', 'Base64 编码或长度无效');
  return bytes;
}

function encode(value, depth) {
  ensure(depth < 32, 'FORMAT', '对象嵌套过深');
  if (value === null || ['string', 'boolean'].includes(typeof value)) {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    ensure(Number.isFinite(value), 'FORMAT', '数值无效');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const values = Array.from(value, (item) => encode(item, depth + 1));
    return '[' + values.join(',') + ']';
  }
  ensure(value && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    'FORMAT', '无法规范化对象');
  return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + encode(value[key], depth + 1)).join(',') + '}';
}

export function canonical(value) {
  return encode(value, 0);
}

export function hash(value) {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex');
}

function exportKey(key, privateKey) {
  return key.export({ type: privateKey ? 'pkcs8' : 'spki', format: 'der' }).toString('base64');
}

export function loadKey(encoded, algorithm, privateKey = false) {
  const bytes = base64(encoded, 32, 256);
  const options = { key: bytes, format: 'der', type: privateKey ? 'pkcs8' : 'spki' };
  let key;
  try {
    key = privateKey ? createPrivateKey(options) : createPublicKey(options);
  } catch {
    throw new DeskError('KEY', '密钥不能解析');
  }
  ensure(key.asymmetricKeyType === algorithm && exportKey(key, privateKey) === encoded,
    'KEY', '密钥类型或编码无效');
  return key;
}

export function newIdentity(institution) {
  const signing = generateKeyPairSync('ed25519');
  const sealing = generateKeyPairSync('x25519');
  return {
    institution: id(institution),
    signPublic: exportKey(signing.publicKey, false),
    signPrivate: exportKey(signing.privateKey, true),
    boxPublic: exportKey(sealing.publicKey, false),
    boxPrivate: exportKey(sealing.privateKey, true),
  };
}

export function publicCard(identity) {
  return { institution: identity.institution, signPublic: identity.signPublic, boxPublic: identity.boxPublic };
}

export function validateCard(input) {
  shape(input, ['institution', 'signPublic', 'boxPublic']);
  id(input.institution);
  loadKey(input.signPublic, 'ed25519');
  loadKey(input.boxPublic, 'x25519');
  return input;
}

export function validateIdentity(input) {
  shape(input, ['institution', 'signPublic', 'boxPublic', 'signPrivate', 'boxPrivate']);
  const card = validateCard(publicCard(input));
  for (const [publicName, privateName, scheme] of [
    ['signPublic', 'signPrivate', 'ed25519'],
    ['boxPublic', 'boxPrivate', 'x25519'],
  ]) {
    const privateKey = loadKey(input[privateName], scheme, true);
    ensure(exportKey(createPublicKey(privateKey), false) === card[publicName], 'KEY', '公私钥不匹配');
  }
  return input;
}

const envelopeProtocol = 'referral-envelope/1';
const receiptProtocol = 'referral-receipt/1';

function signed(protocol, data, key) {
  return sign(null, Buffer.from(canonical([protocol, data])), loadKey(key, 'ed25519', true)).toString('base64');
}

function authentic(protocol, data, signature, key) {
  ensure(verify(null, Buffer.from(canonical([protocol, data])), loadKey(key, 'ed25519'), base64(signature, 64)),
    'SIGNATURE', '对端签名不匹配');
}

function validateHeader(header) {
  shape(header, ['from', 'to', 'message', 'issued', 'expires', 'ephemeral', 'nonce']);
  id(header.from);
  id(header.to);
  id(header.message);
  int(header.issued);
  int(header.expires);
  ensure(header.expires > header.issued, 'FORMAT', '密封件无有效期');
  loadKey(header.ephemeral, 'x25519');
  base64(header.nonce, 12);
}

function encryptionKey(privateKey, publicKey, header) {
  let shared;
  try {
    shared = diffieHellman({ privateKey, publicKey });
  } catch {
    throw new DeskError('KEY', '不能建立点对点密封密钥');
  }
  return Buffer.from(hkdfSync('sha256', shared, base64(header.nonce, 12),
    Buffer.from(canonical([envelopeProtocol, header])), 32));
}

export function seal({ message, expires, now, payload, from, to }) {
  const pair = generateKeyPairSync('x25519');
  const header = {
    message,
    from: from.institution,
    to: to.institution,
    issued: now,
    expires,
    ephemeral: exportKey(pair.publicKey, false),
    nonce: randomBytes(12).toString('base64'),
  };
  validateHeader(header);
  const bytes = Buffer.from(canonical(payload));
  ensure(bytes.length <= 65_536, 'FORMAT', '报告信封大小超出上限');
  const key = encryptionKey(pair.privateKey, loadKey(to.boxPublic, 'x25519'), header);
  const cipher = createCipheriv('aes-256-gcm', key, base64(header.nonce, 12));
  cipher.setAAD(Buffer.from(canonical(header)));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]).toString('base64');
  const body = { header, ciphertext, tag: cipher.getAuthTag().toString('base64') };
  return { protocol: envelopeProtocol, ...body, signature: signed(envelopeProtocol, body, from.signPrivate) };
}

export function envelopeRoute(input) {
  shape(input, ['protocol', 'header', 'ciphertext', 'tag', 'signature']);
  ensure(input.protocol === envelopeProtocol, 'FORMAT', '无法识别密封件版本');
  validateHeader(input.header);
  base64(input.ciphertext, 1, 65_536);
  base64(input.tag, 16);
  base64(input.signature, 64);
  return input.header;
}

export function checkEnvelope(input, sender, recipient) {
  const header = envelopeRoute(input);
  ensure(header.to === recipient && header.from === sender.institution, 'ROUTE', '密封件机构绑定不符');
  const body = { header, ciphertext: input.ciphertext, tag: input.tag };
  authentic(envelopeProtocol, body, input.signature, sender.signPublic);
  return header;
}

export function openEnvelope(input, receiver, sender) {
  const header = checkEnvelope(input, sender, receiver.institution);
  const key = encryptionKey(loadKey(receiver.boxPrivate, 'x25519', true), loadKey(header.ephemeral, 'x25519'), header);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, base64(header.nonce, 12));
    decipher.setAAD(Buffer.from(canonical(header)));
    decipher.setAuthTag(base64(input.tag, 16));
    const bytes = Buffer.concat([decipher.update(base64(input.ciphertext, 1, 65_536)), decipher.final()]);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new DeskError('SEALED_DATA', '密文认证或正文解码失败');
  }
}

export const outcomes = ['APPLIED', 'ALREADY_CURRENT', 'REJECTED', 'DEFERRED'];

const pullProtocol = 'referral-pull/1';
const collectProtocol = 'referral-collect/1';
const releaseProtocol = 'referral-release/1';
const commitmentProtocol = 'referral-commitment/1';

export const pullCommitmentStates = ['COMMITTED', 'DENIED', 'COLLECTED', 'DELIVERED', 'REJECTED', 'ABANDONED', 'EXPIRED'];

function signedDocument(protocol, body, key) {
  return { protocol, body, signature: signed(protocol, body, key) };
}

function openDocument(protocol, document, sender, receiver, validate) {
  shape(document, ['protocol', 'body', 'signature']);
  ensure(document.protocol === protocol, 'FORMAT', '无法识别签名文件版本');
  base64(document.signature, 64);
  const body = validate(document.body);
  ensure(body.from === sender.institution && body.to === receiver.institution, 'ROUTE', '签名文件机构绑定不符');
  authentic(protocol, body, document.signature, sender.signPublic);
  return body;
}

function pullBody(input) {
  shape(input, ['from', 'to', 'request', 'grantId', 'referral', 'subject', 'purpose', 'report', 'version', 'ttlMs', 'time']);
  id(input.from);
  id(input.to);
  id(input.request);
  id(input.grantId);
  id(input.referral);
  id(input.subject);
  id(input.purpose);
  id(input.report);
  ensure(input.version === null || int(input.version, 1) === input.version, 'FORMAT', '请求版本需为空或正整数');
  int(input.ttlMs, 1);
  int(input.time);
  return input;
}

export function createPull(input, identity) {
  return signedDocument(pullProtocol, pullBody(input), identity.signPrivate);
}

export function checkPull(document, sender, receiver) {
  return openDocument(pullProtocol, document, sender, receiver, pullBody);
}

function collectBody(input) {
  shape(input, ['from', 'to', 'request', 'time']);
  id(input.from);
  id(input.to);
  id(input.request);
  int(input.time);
  return input;
}

export function createCollect(input, identity) {
  return signedDocument(collectProtocol, collectBody(input), identity.signPrivate);
}

export function checkCollect(document, sender, receiver) {
  return openDocument(collectProtocol, document, sender, receiver, collectBody);
}

function releaseBody(input) {
  shape(input, ['from', 'to', 'request', 'reason', 'time']);
  id(input.from);
  id(input.to);
  id(input.request);
  text(input.reason, 300);
  int(input.time);
  return input;
}

export function createRelease(input, identity) {
  return signedDocument(releaseProtocol, releaseBody(input), identity.signPrivate);
}

export function checkRelease(document, sender, receiver) {
  return openDocument(releaseProtocol, document, sender, receiver, releaseBody);
}

function commitmentBody(input) {
  shape(input, ['from', 'to', 'request', 'grantId', 'report', 'version', 'digest', 'message', 'packetHash',
    'expires', 'state', 'reason', 'note', 'time']);
  id(input.from);
  id(input.to);
  id(input.request);
  id(input.grantId);
  id(input.report);
  ensure(input.version === null || int(input.version, 1) === input.version, 'FORMAT', '承诺版本需为空或正整数');
  ensure(input.digest === null || hex(input.digest) === input.digest, 'FORMAT', '报告摘要格式无效');
  ensure(input.message === null || id(input.message) === input.message, 'FORMAT', '送件标识格式无效');
  ensure(input.packetHash === null || hex(input.packetHash) === input.packetHash, 'FORMAT', '密封摘要格式无效');
  ensure(input.expires === null || int(input.expires) === input.expires, 'FORMAT', '承诺期限格式无效');
  ensure(pullCommitmentStates.includes(input.state), 'FORMAT', '承诺状态无效');
  id(input.reason);
  ensure(input.note === null || text(input.note, 300) === input.note, 'FORMAT', '附注文本超出上限');
  int(input.time);
  return input;
}

export function createCommitment(input, identity) {
  return signedDocument(commitmentProtocol, commitmentBody(input), identity.signPrivate);
}

export function checkCommitment(document, sender, receiver) {
  return openDocument(commitmentProtocol, document, sender, receiver, commitmentBody);
}

function receiptBody(input) {
  shape(input, ['from', 'to', 'message', 'packetHash', 'outcome', 'reason', 'time']);
  id(input.from);
  id(input.to);
  id(input.message);
  hex(input.packetHash);
  ensure(outcomes.includes(input.outcome), 'FORMAT', '回执状态无效');
  id(input.reason);
  int(input.time);
  return input;
}

export function closeReceipt(packet, decision, identity, now) {
  const body = receiptBody({
    from: identity.institution,
    to: packet.header.from,
    message: packet.header.message,
    packetHash: hash(packet),
    outcome: decision.outcome,
    reason: decision.reason,
    time: now,
  });
  return { protocol: receiptProtocol, body, signature: signed(receiptProtocol, body, identity.signPrivate) };
}

export function checkReceipt(receipt, sender, receiver) {
  shape(receipt, ['protocol', 'body', 'signature']);
  ensure(receipt.protocol === receiptProtocol, 'FORMAT', '无法识别回执版本');
  const body = receiptBody(receipt.body);
  ensure(body.from === sender.institution && body.to === receiver.institution, 'ROUTE', '回执机构绑定不符');
  authentic(receiptProtocol, body, receipt.signature, sender.signPublic);
  return body;
}
