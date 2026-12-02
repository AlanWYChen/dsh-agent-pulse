import test from 'node:test';
import assert from 'node:assert/strict';
import { initState, reduceEvent } from '../src/engine.js';
import { ActivityCoordinator, SUMMARY_VERSION } from '../src/coordinator.js';

const tap = '# tests 2\n# pass 2\n# fail 0\n[exit code: 0]';

// A real test-only turn: recorded test runs, zero recorded edits, finalized.
function testOnlyState(id = 'root') {
  let state = initState({ id });
  let seq = 0;
  const append = (type, data) => {
    state = reduceEvent(state, { type, seq: seq++, time: 1000 + seq, data });
  };
  append('turn/start', { turn: 3 });
  append('tool/call', {
    turn: 3,
    step: 1,
    callId: 'tests',
    name: 'bash',
    arguments: JSON.stringify({ command: 'node --test' }),
  });
  append('tool/result', {
    turn: 3,
    step: 1,
    message: {
      toolCallId: 'tests',
      content: [{ type: 'text', text: tap }],
    },
  });
  append('turn/end', { turn: 3, reason: { kind: 'completed' } });
  return state;
}

function editedState(id = 'root') {
  let state = initState({ id });
  let seq = 0;
  const append = (type, data) => {
    state = reduceEvent(state, { type, seq: seq++, time: 1000 + seq, data });
  };
  append('turn/start', { turn: 1 });
  append('tool/call', {
    turn: 1,
    step: 1,
    callId: 'edit-1',
    name: 'edit',
    arguments: JSON.stringify({
      file_path: '/project/model-settings.js',
      old_string: 'const summaryModel = chatModel;',
      new_string:
        'const saved = await modelSettings.save({ provider, model });',
    }),
  });
  append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      toolCallId: 'edit-1',
      content: [{ type: 'text', text: 'Updated file' }],
    },
  });
  append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  return state;
}

const session = (id = 'root') => ({
  id,
  requestHeader: () => ({ config: { provider: 'test', model: 'test' } }),
});

function memoryTable() {
  const map = new Map();
  return {
    entries: () => map.entries(),
    put: async (key, value) => {
      map.set(key, structuredClone(value));
    },
    delete: async (key) => map.delete(key),
    get: (key) => map.get(key),
    map,
  };
}

const summaryRecords = (table) =>
  [...table.map.entries()]
    .filter(([key]) => key.startsWith('summary_'))
    .map(([, value]) => value);

const settled = async (coordinator) => {
  for (let i = 0; i < 100; i++) {
    if (!coordinator.running) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw Error('summary did not settle');
};

const cardOf = (snapshot, id = 'outcome:3') =>
  snapshot.sessions
    .find((entry) => entry.sessionId === 'root')
    .cards.find((card) => card.id === id);

test('a finalized no-edit card writes one deterministic insufficient record without calling the model', async () => {
  const state = testOnlyState();
  const outcome = state.cards.find((card) => card.category === 'outcome');
  assert.ok(outcome, 'fixture must contain a finalized outcome card');
  assert.equal(outcome._finalized, true);
  assert.deepEqual(outcome.files, []);
  assert.equal((outcome._changes || []).length, 0);
  assert.ok(!outcome._workspaceRef);
  assert.notEqual(outcome._delegatedActivity, true);

  const table = memoryTable();
  let calls = 0;
  const coordinator = new ActivityCoordinator({
    table,
    summarize: async () => {
      calls++;
      return {
        title: 'Should never be requested',
        summary:
          'A test-only turn has no recorded edits, so this summary must not be generated.',
      };
    },
  });

  coordinator.update(session(), state);
  await settled(coordinator);

  assert.equal(calls, 0, 'a no-edit card must not call summarize');
  const records = summaryRecords(table);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'insufficient');
  assert.equal(records[0].rejectionReason, 'no-recorded-changes');
  assert.equal(records[0].version, SUMMARY_VERSION);
  assert.equal(typeof records[0].createdAt, 'number');

  const card = cardOf(coordinator.snapshot('root'));
  assert.equal(card.summaryStatus, 'insufficient');
  assert.equal(card.title, 'No edits recorded in this turn');
  assert.match(
    card.summary,
    /No file edits were recorded directly in this outcome/,
  );
  assert.equal(card.summaryIssue, 'no-recorded-changes');
  assert.equal(card.summarySource, 'unavailable');
  assert.equal(card.summaryUpdatedAt, records[0].createdAt);

  await coordinator.close();
});

test('requestSummary for a no-edit card answers synchronously, spends nothing, and is idempotent', async () => {
  const table = memoryTable();
  let calls = 0;
  const coordinator = new ActivityCoordinator({
    table,
    summarize: async () => {
      calls++;
      return {
        title: 'Should never be requested',
        summary:
          'A test-only turn has no recorded edits, so this summary must not be generated.',
      };
    },
  });

  coordinator.update(session(), testOnlyState());
  await settled(coordinator);
  const before = cardOf(coordinator.snapshot('root'));
  assert.equal(typeof before.summaryUpdatedAt, 'number');

  const first = coordinator.requestSummary(session(), 'outcome:3');
  assert.equal(first?.status, 'insufficient');
  assert.match(String(first?.reason || ''), /No file edits/);
  assert.equal(calls, 0, 'requestSummary must not call summarize');

  const after = cardOf(coordinator.snapshot('root'));
  assert.equal(after.summaryStatus, 'insufficient');
  assert.equal(after.summaryUpdatedAt, before.summaryUpdatedAt);

  const second = coordinator.requestSummary(session(), 'outcome:3');
  assert.equal(second?.status, 'insufficient');
  assert.match(String(second?.reason || ''), /No file edits/);
  assert.equal(calls, 0);
  const repeated = cardOf(coordinator.snapshot('root'));
  assert.equal(
    repeated.summaryUpdatedAt,
    before.summaryUpdatedAt,
    'repeated requests must not advance the revision',
  );

  await coordinator.close();
});

test('every public snapshot card exposes summaryUpdatedAt, null when no record exists', async () => {
  const coordinator = new ActivityCoordinator({ enabled: false });
  coordinator.update(session(), testOnlyState());
  const card = cardOf(coordinator.snapshot('root'));

  assert.ok(
    Object.hasOwn(card, 'summaryUpdatedAt'),
    'summaryUpdatedAt must always be exposed',
  );
  assert.equal(card.summaryUpdatedAt, null);

  await coordinator.close();
});

test('an edited card without supported context stays insufficient with its explicit context issue', async () => {
  const table = memoryTable();
  const coordinator = new ActivityCoordinator({
    table,
    prepareContext: async () => ({
      input: { changes: [], limitations: ['Historical edits unavailable'] },
    }),
    summarize: async () => assert.fail('Do not spend on a filename-only guess'),
  });

  coordinator.update(session(), editedState());
  await settled(coordinator);

  const card = cardOf(coordinator.snapshot('root'), 'outcome:1');
  assert.equal(card.summaryStatus, 'insufficient');
  assert.equal(card.title, 'Behavior summary unavailable');
  assert.match(card.summary, /not enough supported context/);
  assert.equal(card.summaryIssue, 'no-supported-change-context');
  assert.equal(typeof card.summaryUpdatedAt, 'number');

  await coordinator.close();
});

test('regeneration of an identical ready summary advances summaryUpdatedAt monotonically', async () => {
  const realNow = Date.now;
  const frozen = 20_000;
  Date.now = () => frozen;

  try {
    const table = memoryTable();
    const coordinator = new ActivityCoordinator({
      table,
      prepareContext: async () => ({
        input: {
          changes: [
            {
              before: 'const summaryModel = chatModel;',
              after:
                'const saved = await modelSettings.save({ provider, model });',
            },
          ],
        },
      }),
      summarize: async () => ({
        title: 'Independent summary-model selection',
        summary:
          'Added persistent provider and model selection for activity summaries so they no longer have to use the main chat model.',
        supportingChangeIds: ['change-1'],
      }),
    });

    coordinator.update(session(), editedState());
    await settled(coordinator);

    const firstRecord = summaryRecords(table).at(-1);
    assert.equal(firstRecord.status, 'ready');
    const first = cardOf(coordinator.snapshot('root'), 'outcome:1');
    assert.equal(typeof first.summaryUpdatedAt, 'number');
    assert.equal(first.summaryUpdatedAt, firstRecord.createdAt);

    const queued = coordinator.requestSummary(session(), 'outcome:1');
    assert.equal(queued?.status, 'queued');
    await settled(coordinator);

    const secondRecord = summaryRecords(table).at(-1);
    assert.ok(
      secondRecord.createdAt > firstRecord.createdAt,
      'every newly written record must advance createdAt strictly, even within one millisecond',
    );
    const second = cardOf(coordinator.snapshot('root'), 'outcome:1');
    assert.ok(
      second.summaryUpdatedAt > first.summaryUpdatedAt,
      'forced regeneration must advance summaryUpdatedAt',
    );
    assert.equal(second.title, first.title);
    assert.equal(second.summary, first.summary);

    await coordinator.close();
  } finally {
    Date.now = realNow;
  }
});
