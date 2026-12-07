import { open, writeFile } from 'node:fs/promises';
import { stdin, stdout, stderr } from 'node:process';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { DeskError, ensure, newIdentity, publicCard } from '../exchange/wire.js';

const maxInput = 160_000;
const methods = new Map([
  ['card', ['card', 'none']],
  ['peer-add', ['connect', 'required']],
  ['peer-disable', ['disable', 'required']],
  ['peers', ['peers', 'none']],
  ['grant-add', ['grant', 'required']],
  ['grant-withdraw', ['withdraw', 'required']],
  ['grants', ['grants', 'optional']],
  ['issue', ['issue', 'required']],
  ['prepare', ['prepare', 'required']],
  ['offer', ['offer', 'required']],
  ['receive', ['receive', 'required']],
  ['retry', ['retry', 'required']],
  ['ack', ['acknowledge', 'required']],
  ['pull-request', ['pullRequest', 'required']],
  ['pull-answer', ['pullAnswer', 'required']],
  ['pull-token', ['pullCollectToken', 'required']],
  ['pull-collected', ['pullCollected', 'required']],
  ['pull-abandon', ['pullAbandon', 'required']],
  ['pull-abandon-accept', ['pullAbandonAccept', 'required']],
  ['pull-respond', ['pullRespond', 'required']],
  ['pull-fetch', ['pullFetch', 'required']],
  ['pull-release', ['pullRelease', 'required']],
  ['pulls', ['pulls', 'optional']],
  ['pull-detail', ['pullDetail', 'required']],
  ['pull-requests', ['pullRequests', 'optional']],
  ['pull-request-detail', ['pullRequestDetail', 'required']],
  ['outgoing', ['outgoing', 'optional']],
  ['outgoing-detail', ['outgoingDetail', 'required']],
  ['incoming', ['incoming', 'optional']],
  ['incoming-detail', ['incomingDetail', 'required']],
  ['report', ['report', 'required']],
  ['timeline', ['timeline', 'required']],
  ['referral', ['referral', 'required']],
  ['audit', ['audit', 'optional']],
  ['expire', ['expire', 'optional']],
  ['verify', ['verify', 'none']],
]);

function help() {
  return [
    'node bin/desk.js identity-new <机构标识> <私有身份文件>',
    'node bin/desk.js --db <数据库> --identity <私有身份文件> <操作> [JSON文件或-]',
    ...[...methods].map(([name, [, input]]) => '  ' + name
      + (input === 'required' ? ' <JSON文件或->' : input === 'optional' ? ' [JSON文件或-]' : '')),
  ].join('\n');
}

async function collect(stream) {
  const chunks = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    ensure(size <= maxInput, 'FORMAT', 'JSON 输入超出大小上限');
    chunks.push(part);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new DeskError('FORMAT', '无法读取 UTF-8 JSON');
  }
}

async function readJson(path, privateFile = false) {
  if (path === '-') {
    ensure(!privateFile, 'FORMAT', '私有身份文件必须独立存放');
    return collect(stdin);
  }
  const handle = await open(path, 'r');
  try {
    const info = await handle.stat();
    ensure(info.isFile() && info.size <= maxInput, 'FORMAT', '需要符合大小上限的普通文件');
    ensure(!privateFile || (info.mode & 0o077) === 0, 'KEY', '私有身份文件权限过宽');
    return await collect(handle.createReadStream({ autoClose: false }));
  } finally {
    await handle.close();
  }
}

async function initialize(institution, path) {
  const identity = newIdentity(institution);
  await writeFile(path, JSON.stringify(identity) + '\n', { flag: 'wx', mode: 0o600 });
  return publicCard(identity);
}

function argumentsFor(input, path) {
  if (input === 'none') {
    ensure(path === undefined, 'FORMAT', '此操作不接收输入');
    return [];
  }
  if (input === 'required') {
    ensure(path !== undefined, 'FORMAT', '需要 JSON 文件或标准输入');
  }
  return path === undefined ? [] : [path];
}

async function privateDatabase(path) {
  const directory = dirname(resolve(path));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = await stat(directory);
  ensure(parent.isDirectory() && (parent.mode & 0o077) === 0, 'IO', '数据库目录须仅本用户可访问');
  const handle = await open(path, 'a', 0o600);
  try {
    const info = await handle.stat();
    ensure(info.isFile() && (info.mode & 0o077) === 0, 'IO', '数据库文件权限过宽');
  } finally {
    await handle.close();
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    stdout.write(help() + '\n');
    return;
  }
  if (args[0] === 'identity-new') {
    ensure(args.length === 3, 'FORMAT', '请提供机构标识和私有身份文件');
    stdout.write(JSON.stringify(await initialize(args[1], args[2]), null, 2) + '\n');
    return;
  }
  ensure(args.length >= 5 && args.length <= 6 && args[0] === '--db' && args[2] === '--identity',
    'FORMAT', '请提供数据库、私有身份文件和操作');
  const [, path, , identityFile, command, dataFile] = args;
  ensure(methods.has(command), 'FORMAT', '未知操作');
  const [method, input] = methods.get(command);
  const param = argumentsFor(input, dataFile);
  const identity = await readJson(identityFile, true);
  ensure(resolve(path) !== resolve(identityFile), 'FORMAT', '数据库和身份文件须使用不同路径');
  const data = param.length ? [await readJson(param[0])] : [];
  await privateDatabase(path);
  const desk = new ExchangeDesk(path, identity);
  try {
    const result = desk[method](...data);
    stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    desk.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  stderr.write(JSON.stringify({ code: error.code ?? 'IO', message: error.message }) + '\n');
  process.exitCode = 1;
});
