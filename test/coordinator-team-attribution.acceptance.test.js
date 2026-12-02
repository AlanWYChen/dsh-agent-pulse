import test from 'node:test';
import assert from 'node:assert/strict';
import { initState } from '../src/engine.js';
import { ActivityCoordinator } from '../src/coordinator.js';

const session = (id) => ({
  id,
  requestHeader: () => ({ config: { provider: 'test', model: 'test' } }),
});

const card = (id, time, extra = {}) => ({
  id,
  category: 'outcome',
  title: `Result ${id}`,
  summary: `Summary for ${id}`,
  status: 'completed',
  time,
  agentId: 'root',
  evidence: [],
  files: [],
  verification: { status: 'not-run', label: 'No test evidence' },
  testRuns: [],
  ...extra,
});

const teamAssignment = (overrides = {}) => ({
  id: 'team-a',
  parentSessionId: 'root',
  parentCardId: 'outcome:2',
  parentTurn: 2,
  childSessionId: 'child',
  label: 'Author acceptance tests',
  kind: 'team',
  status: 'accepted',
  ...overrides,
});

const run = (id, sessionId, overrides = {}) => ({
  id,
  sessionId,
  callSeq: 1,
  startedAt: 1000,
  executionStatus: 'completed',
  resultStatus: 'passed',
  counts: { passed: 1, failed: 0, skipped: 0 },
  ...overrides,
});

async function snapshotOf(states) {
  const coordinator = new ActivityCoordinator({ enabled: false });
  for (const state of Object.values(states))
    coordinator.update(session(state.sessionId), state);
  const snapshot = coordinator.snapshot('root');
  await coordinator.close();
  return snapshot;
}

const rootView = (snapshot) =>
  snapshot.sessions.find((entry) => entry.sessionId === 'root');

const viewsOf = (snapshot, id) =>
  snapshot.sessions.find((entry) => entry.sessionId === id)?.cards || [];

test('a team assignment attaches every child view card, not only input-matched turns', async () => {
  const root = {
    ...initState({ id: 'root' }),
    cards: [card('outcome:2', 1000)],
    assignments: [teamAssignment()],
  };
  const child = {
    ...initState({ id: 'child', origin: 'subagent', parentSession: 'root' }),
    cards: [
      card('outcome:1', 1100, { inputMessageIds: ['m1'] }),
      card('outcome:2', 1200, { inputMessageIds: ['m2'] }),
      card('outcome:3', 1300),
    ],
  };

  const snapshot = await snapshotOf({ root, child });
  const owner = rootView(snapshot).cards.find(
    (entry) => entry.id === 'outcome:2',
  );
  const subtask = owner.subtasks?.find((entry) => entry.id === 'team-a');

  assert.ok(subtask, 'the team assignment must produce a subtask');
  assert.equal(subtask.sessionId, 'child');
  assert.equal(subtask.label, 'Author acceptance tests');
  assert.deepEqual(
    subtask.cards.map((entry) => entry.id),
    ['outcome:1', 'outcome:2', 'outcome:3'],
    'every child view card renders under the team subtask',
  );
  assert.equal(subtask.attribution, 'linked');
  assert.equal(subtask.status, 'completed');
});

test('a team subtask merges child test runs with the owner runs, deduped by session and run id', async () => {
  const root = {
    ...initState({ id: 'root' }),
    cards: [
      card('outcome:2', 1000, {
        testRuns: [run('parent-run', 'root', { startedAt: 500 })],
      }),
    ],
    assignments: [teamAssignment()],
  };
  const child = {
    ...initState({ id: 'child', origin: 'subagent', parentSession: 'root' }),
    cards: [
      card('outcome:1', 1100, {
        testRuns: [run('dup', 'child', { startedAt: 2000 })],
      }),
      card('outcome:2', 1200, {
        testRuns: [run('dup', 'child', { startedAt: 2000 })],
      }),
    ],
  };

  const snapshot = await snapshotOf({ root, child });
  const owner = rootView(snapshot).cards.find(
    (entry) => entry.id === 'outcome:2',
  );
  const runs = owner.testRuns.map((entry) => [entry.sessionId, entry.id]);

  assert.ok(
    runs.some(([id, runId]) => id === 'root' && runId === 'parent-run'),
    'the owner keeps its own test run',
  );
  assert.equal(
    runs.filter(([id, runId]) => id === 'child' && runId === 'dup').length,
    1,
    'child runs are merged and deduped',
  );
});

test('a session with assignments does not roll descendants into non-owning cards', async () => {
  const root = {
    ...initState({ id: 'root' }),
    cards: [
      card('outcome:2', 1000),
      card('outcome:5', 500, { testRuns: [run('own', 'root')] }),
    ],
    assignments: [teamAssignment()],
  };
  const child = {
    ...initState({ id: 'child', origin: 'subagent', parentSession: 'root' }),
    cards: [card('outcome:1', 1100, { testRuns: [run('child-run', 'child')] })],
  };

  const snapshot = await snapshotOf({ root, child });
  const other = rootView(snapshot).cards.find(
    (entry) => entry.id === 'outcome:5',
  );

  assert.deepEqual(
    other.testRuns.map((entry) => entry.id),
    ['own'],
    'non-owning parent cards keep only their own runs',
  );
});

test('a team assignment whose child recorded no outcomes stays unavailable with a no-outcomes reason', async () => {
  const root = {
    ...initState({ id: 'root' }),
    cards: [card('outcome:2', 1000)],
    assignments: [teamAssignment({ childSessionId: 'empty-child' })],
  };
  const child = {
    ...initState({
      id: 'empty-child',
      origin: 'subagent',
      parentSession: 'root',
    }),
    cards: [],
  };

  const snapshot = await snapshotOf({ root, child });
  const owner = rootView(snapshot).cards.find(
    (entry) => entry.id === 'outcome:2',
  );
  const subtask = owner.subtasks?.find((entry) => entry.id === 'team-a');

  assert.ok(subtask);
  assert.equal(subtask.status, 'unavailable');
  assert.deepEqual(subtask.cards, []);
  assert.match(
    String(subtask.reason || ''),
    /no recorded outcomes/i,
    'the unavailable reason must explain that no child outcomes were recorded',
  );
});

test('a team subtask reflects a failed child outcome per the existing status rules', async () => {
  const root = {
    ...initState({ id: 'root' }),
    cards: [card('outcome:2', 1000)],
    assignments: [teamAssignment()],
  };
  const child = {
    ...initState({ id: 'child', origin: 'subagent', parentSession: 'root' }),
    cards: [card('outcome:1', 1100, { status: 'failed' })],
  };

  const snapshot = await snapshotOf({ root, child });
  const owner = rootView(snapshot).cards.find(
    (entry) => entry.id === 'outcome:2',
  );
  const subtask = owner.subtasks?.find((entry) => entry.id === 'team-a');

  assert.ok(subtask);
  assert.deepEqual(
    subtask.cards.map((entry) => entry.id),
    ['outcome:1'],
  );
  assert.equal(subtask.status, 'failed');
  assert.equal(subtask.attribution, 'linked');
});

test('child cards attached to a team subtask are decorated recursively', async () => {
  const root = {
    ...initState({ id: 'root' }),
    cards: [card('outcome:2', 1000)],
    assignments: [teamAssignment()],
  };
  const child = {
    ...initState({ id: 'child', origin: 'subagent', parentSession: 'root' }),
    cards: [card('outcome:1', 1100)],
    assignments: [
      teamAssignment({
        id: 'team-nested',
        parentSessionId: 'child',
        parentCardId: 'outcome:1',
        parentTurn: 1,
        childSessionId: 'grand',
        label: 'Nested acceptance tests',
      }),
    ],
  };
  const grand = {
    ...initState({ id: 'grand', origin: 'subagent', parentSession: 'child' }),
    cards: [card('outcome:1', 1200)],
  };

  const snapshot = await snapshotOf({ root, child, grand });
  const owner = rootView(snapshot).cards.find(
    (entry) => entry.id === 'outcome:2',
  );
  const subtask = owner.subtasks?.find((entry) => entry.id === 'team-a');
  assert.ok(subtask);
  const nestedCard = subtask.cards.find((entry) => entry.id === 'outcome:1');
  assert.ok(nestedCard, 'the child card renders under the parent team subtask');
  const nested = nestedCard.subtasks?.find(
    (entry) => entry.id === 'team-nested',
  );
  assert.ok(nested, 'the child card carries its own decorated subtask');
  assert.equal(nested.sessionId, 'grand');
  assert.deepEqual(
    nested.cards.map((entry) => entry.id),
    ['outcome:1'],
  );
});
