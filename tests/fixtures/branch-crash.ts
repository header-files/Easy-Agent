import {
  DefaultAgentManager,
  DefaultExecutionEngine,
  createLogger,
} from '../../src/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
  TransactionJournal,
} from '../../src/runtime/persistence/index.ts';

const [, , dir, point] = process.argv;
const runtime = await openPersistenceRuntime(dir!);
const store = new PersistenceBridge(runtime);
const logger = createLogger({ destination: { write() {} } });
const manager = new DefaultAgentManager(
  new DefaultExecutionEngine({ logger }),
  {
    run() {
      throw Error('unexpected execution');
    },
  },
  { persistence: store, logger, sessionIdFactory: () => 'fixed-child' },
);
manager.restoreSession({
  projection: store.projections.sessions.get('root')!,
  messages: [],
});

const prepare = TransactionJournal.prototype.appendPreparedFixed;
TransactionJournal.prototype.appendPreparedFixed = async function (tx, hooks) {
  if (point === 'before') process.exit(77);
  await prepare.call(this, tx, hooks);
  if (point === 'prepared') process.exit(77);
};
const commit = TransactionJournal.prototype.appendCommitted;
TransactionJournal.prototype.appendCommitted = async function (id, hooks) {
  if (point === 'operations') process.exit(77);
  const result = await commit.call(this, id, hooks);
  if (point === 'committed') process.exit(77);
  return result;
};
await manager.branchSession('root', 'e', async () => {});
throw Error('crash hook missed');
