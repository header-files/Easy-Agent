import assert from 'node:assert/strict';
import { hasSteer } from '../../src/index.ts';
import { InboxService } from '../../src/agent/inbox/index.ts';
import { TransactionJournal } from '../../src/runtime/persistence/index.ts';
import { open } from './phase-3.7.ts';

const [, , root, scenario, event, boundary] = process.argv;
let target: string | undefined;
const prepare = TransactionJournal.prototype.appendPreparedFixed;
const commit = TransactionJournal.prototype.appendCommitted;
TransactionJournal.prototype.appendPreparedFixed = async function (tx, hooks) {
  if (
    tx.operations.some(
      (op) => op.target === 'session_events' && op.record.type === event,
    )
  ) {
    target = tx.transactionId;
    if (boundary === 'before') process.exit(77);
  }
  await prepare.call(this, tx, hooks);
  if (tx.transactionId === target && boundary === 'prepared') process.exit(77);
};
TransactionJournal.prototype.appendCommitted = async function (id, hooks) {
  if (id === target && boundary === 'before-commit') process.exit(77);
  const result = await commit.call(this, id, hooks);
  if (id === target && boundary === 'committed') process.exit(77);
  return result;
};

let steer: () => Promise<void>;
const { service } = await open(root!, async () => {
  if (scenario === 'steer') await steer();
  else if (scenario !== 'approval') throw Error('unexpected model call');
});
const { sessionId: s } = service.listSessions()[0]!;
if (scenario === 'follow') {
  // Both inputs must be durable before the first claim, regardless of I/O speed.
  const ready = Promise.withResolvers<void>();
  const claim = InboxService.prototype.claimNext;
  InboxService.prototype.claimNext = async function (...args) {
    await ready.promise;
    return claim.apply(this, args);
  };
  await service.submitFollowUp(s, 'one');
  await service.submitFollowUp(s, 'two');
  ready.resolve();
} else if (scenario === 'steer') {
  const run = service.submit(s, 'start');
  steer = async () => {
    assert.ok(hasSteer(service));
    await service.submitSteer(s, run.executionId, 'control');
  };
  await run.result;
} else if (scenario === 'approval') {
  service.subscribeApprovals((a) => {
    if (a.status === 'PENDING') void service.decideApproval(s, a.id, 'approve');
  });
  await service.submit(s, 'write:note').result;
} else if (scenario === 'recovery') {
  const h = await service.recoverExecution(s, 'old');
  assert.equal(h.status, 'CREATED');
  const outcome = await h.completion;
  await outcome.execution?.result;
}
if (scenario !== 'follow') throw Error('crash hook missed');
