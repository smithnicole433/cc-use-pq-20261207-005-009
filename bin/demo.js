import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

function setup(path) {
  const identities = {
    lab: newIdentity('demo-lab'),
    hospital: newIdentity('demo-hospital'),
  };
  let now = 1_800_000_000_000;
  const open = (name) => new ExchangeDesk(join(path, name + '.sqlite'), identities[name], { clock: () => now });
  return { open, advance: () => { now += 1000; }, get now() { return now; } };
}

function signReport(desk, expectedVersion, summary) {
  return desk.issue({
    report: 'demo-report',
    referral: 'demo-referral',
    subject: 'person-token',
    expectedVersion,
    content: { kind: 'synthetic-lab-summary', summary },
  });
}

function exchange(directory) {
  const environment = setup(directory);
  const lab = environment.open('lab');
  let hospital = environment.open('hospital');
  try {
    lab.connect(hospital.card());
    hospital.connect(lab.card());
    const access = {
      id: 'test-consult',
      referral: 'demo-referral',
      subject: 'person-token',
      purpose: 'consultation',
      starts: environment.now - 1000,
      ends: environment.now + 60_000,
      allowance: 2,
    };
    lab.grant({ ...access, peer: hospital.card().institution, direction: 'out' });
    hospital.grant({ ...access, peer: lab.card().institution, direction: 'in' });
    const issued = signReport(lab, 0, '示例原始结论');
    signReport(lab, 1, '示例补充说明');

    const first = lab.prepare({ grantId: access.id, report: issued.report, version: 1, ttlMs: 30_000 });
    const second = lab.prepare({ grantId: access.id, report: issued.report, version: 2, ttlMs: 30_000 });
    const late = lab.offer({ message: second.message });
    assert.equal(JSON.stringify(late.packet).includes('示例补充说明'), false);
    const pending = hospital.receive(late.packet);
    assert.equal(pending.reason, 'PREDECESSOR_MISSING');
    assert.equal(lab.acknowledge(pending.receipt).state, 'DEFERRED');
    hospital.close();
    hospital = null;
    hospital = environment.open('hospital');
    environment.advance();

    const earlier = hospital.receive(lab.offer({ message: first.message }).packet);
    assert.equal(earlier.outcome, 'APPLIED');
    assert.equal(lab.acknowledge(earlier.receipt).state, 'DELIVERED');
    const current = hospital.retry({ peer: lab.card().institution, message: second.message });
    assert.equal(current.outcome, 'APPLIED');
    assert.equal(lab.acknowledge(current.receipt).state, 'DELIVERED');
    assert.deepEqual(hospital.receive(late.packet).receipt, current.receipt);
    const report = hospital.report({ peer: lab.card().institution, report: issued.report });
    assert.equal(report.version, 2);

    const stopped = lab.withdraw({ id: access.id, direction: 'out', reason: '示例办理完成' });
    assert.equal(stopped.stopped, 0);
    return {
      firstReceivingDecision: pending.reason,
      repairedReportVersion: report.version,
      deliveredVersions: lab.outgoing({ state: 'DELIVERED' }).map((entry) => entry.version).sort(),
      receiverAudit: hospital.verify(),
      senderAudit: lab.verify(),
    };
  } finally {
    lab.close();
    hospital?.close();
  }
}

const directory = mkdtempSync(join(tmpdir(), 'clinical-exchange-demo-'));
try {
  console.log(JSON.stringify(exchange(directory), null, 2));
} finally {
  rmSync(directory, { force: true, recursive: true });
}
