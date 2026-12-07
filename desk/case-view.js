import { id, shape } from '../exchange/wire.js';

export function referralView(db, input) {
  shape(input, ['referral', 'peer']);
  const referral = id(input.referral);
  const peer = id(input.peer);
  const permits = db.all(`SELECT id, direction, purpose, starts, ends, allowance, used, withdrawn
    FROM grants WHERE referral=? AND peer=? ORDER BY direction,id`, referral, peer);
  const current = db.all(`SELECT r.report, r.version, r.received_at AS receivedAt,
      r.content_hash AS digest, r.source_message AS sourceMessage
    FROM received_reports r
    WHERE r.referral=? AND r.peer=? AND NOT EXISTS (
      SELECT 1 FROM received_reports newer WHERE newer.peer=r.peer AND newer.report=r.report
        AND newer.version>r.version)
    ORDER BY r.report`, referral, peer);
  const outgoing = db.all(`SELECT o.message,o.report,o.version,o.kind,o.pull_request AS pullRequest,o.state,
      o.stop_reason AS stopReason,o.receipt_at AS receiptAt
    FROM outgoing o JOIN reports r ON r.report=o.report AND r.version=o.version
    WHERE r.referral=? AND o.peer=? ORDER BY o.report,o.version,o.message`, referral, peer);
  const pulls = db.all(`SELECT request,grant_id AS grantId,report,version AS requestedVersion,state,reason,
      message,packet_hash AS packetHash,expires,updated
    FROM pull_requests WHERE referral=? AND peer=? ORDER BY created,request`, referral, peer);
  return { referral, peer, permits, current, outgoing, pulls };
}
