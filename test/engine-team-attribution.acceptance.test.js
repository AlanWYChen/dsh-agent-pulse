import test from 'node:test';
import assert from 'node:assert/strict';
import { initState, reduceEvent, viewState } from '../src/engine.js';
import { apply, Config } from '../src/index.js';

const DESC =
  'Authors and freezes failing acceptance tests for the activity card UX contract';

// Synthetic, minimal Agent Teams events mirroring the durable session-log shapes.
function fixture() {
  let state = initState({ id: 'root' });
  let seq = 0;
  return {
    get state() {
      return state;
    },
    event(type, data) {
      state = reduceEvent(state, { type, seq: seq++, time: 1000 + seq, data });
      return state;
    },
    spawn(callId, description, turn) {
      this.event('tool/call', {
        turn,
        step: 1,
        callId,
        name: 'spawn_teammate',
        arguments: JSON.stringify({
          name: 'test-author',
          description,
          context: 'fresh',
          prompt: 'SYNTHETIC_PROMPT_BODY',
        }),
      });
    },
    spawnResult(callId, turn) {
      this.event('tool/result', {
        turn,
        step: 1,
        message: {
          toolCallId: callId,
          content: [
            {
              type: 'text',
              text: '{"member":{"target":"test-author","role":"teammate","status":"running","provider":"spawn"}}',
            },
          ],
        },
      });
    },
    member({
      id = 'child-a',
      description = DESC,
      teamId = 'root',
      provider = 'spawn',
      phase = 'provisioning',
    } = {}) {
      this.event('team/member', {
        version: 2,
        teamId,
        member: {
          id,
          name: 'test-author',
          description,
          provider,
          context: 'fresh',
          phase,
        },
      });
    },
    catalog(childId, label) {
      this.event('subagent/catalog', {
        version: 0,
        childId,
        childCreatedAt: 1794362860317,
        mode: 'continuable',
        label,
      });
    },
  };
}

const assignments = (f) => f.state.assignments || [];

const choose = (assignment) => ({
  parentSessionId: assignment.parentSessionId,
  parentCardId: assignment.parentCardId,
  parentTurn: assignment.parentTurn,
  childSessionId: assignment.childSessionId,
  kind: assignment.kind,
  label: assignment.label,
  status: assignment.status,
});

test('spawn_teammate intent survives the tool result and creates one team assignment on the parent turn', () => {
  const f = fixture();
  f.spawn('spawn-1', DESC, 3);
  f.spawnResult('spawn-1', 3);
  // Unrelated durable events between the spawn result and the member arrival must
  // not expire the pending team-spawn intent.
  f.event('tool/call', {
    turn: 3,
    step: 2,
    callId: 'read-1',
    name: 'read',
    arguments: JSON.stringify({ file_path: '/project/README.md' }),
  });
  f.event('tool/result', {
    turn: 3,
    step: 2,
    message: {
      toolCallId: 'read-1',
      content: [{ type: 'text', text: 'README' }],
    },
  });
  f.member({ id: 'child-a', description: DESC });

  assert.deepEqual(assignments(f).map(choose), [
    {
      parentSessionId: 'root',
      parentCardId: 'outcome:3',
      parentTurn: 3,
      childSessionId: 'child-a',
      kind: 'team',
      label: DESC,
      status: 'accepted',
    },
  ]);
  const card = f.state.cards.find((item) => item.id === 'outcome:3');
  assert.ok(card, 'the parent outcome card must be created');
  assert.equal(card._turn, 3);
  assert.equal(card.title, 'Delegated work');
  assert.equal(card._delegatedActivity, true);
  assert.equal(viewState(f.state).assignments[0].kind, 'team');
});

test('team member events arriving before the spawn tool result still create one assignment', () => {
  const f = fixture();
  f.spawn('spawn-2', DESC, 4);
  f.member({ id: 'child-b', description: DESC });
  assert.equal(assignments(f).length, 1);
  assert.equal(assignments(f)[0].childSessionId, 'child-b');
  assert.equal(assignments(f)[0].parentCardId, 'outcome:4');

  f.spawnResult('spawn-2', 4);
  assert.equal(
    assignments(f).length,
    1,
    'the late tool result must not duplicate or remove the assignment',
  );
  assert.equal(assignments(f)[0].kind, 'team');
});

test('subagent/catalog creates the team assignment when the member event did not, without duplicates', () => {
  const f = fixture();
  f.spawn('spawn-3', DESC, 5);
  f.spawnResult('spawn-3', 5);
  f.catalog('child-c', DESC);

  assert.deepEqual(assignments(f).map(choose), [
    {
      parentSessionId: 'root',
      parentCardId: 'outcome:5',
      parentTurn: 5,
      childSessionId: 'child-c',
      kind: 'team',
      label: DESC,
      status: 'accepted',
    },
  ]);

  f.catalog('child-c', DESC);
  assert.equal(
    assignments(f).length,
    1,
    'a repeated catalog row must not duplicate the team assignment',
  );

  f.member({ id: 'child-c', description: DESC });
  assert.equal(
    assignments(f).length,
    1,
    'a member event for an already-linked child must not duplicate the assignment',
  );
});

test('team labels are bounded to a readable preview', () => {
  const long = `${DESC} ${'additional context '.repeat(20)}`;
  assert.ok(long.length > 100);
  const f = fixture();
  f.spawn('spawn-4', long, 6);
  f.spawnResult('spawn-4', 6);
  f.member({ id: 'child-d', description: long });

  const [assignment] = assignments(f);
  assert.ok(assignment, 'a long description still yields one assignment');
  assert.equal(assignment.childSessionId, 'child-d');
  assert.ok(assignment.label.length > 0 && assignment.label.length <= 100);
  assert.ok(assignment.label.startsWith('Authors and freezes'));
});

test('mismatched team member events and a bare spawn result create no assignment', () => {
  const cases = [
    {
      name: 'different team id',
      member: { teamId: 'another-team' },
    },
    {
      name: 'non-spawn provider',
      member: { provider: 'native' },
    },
    {
      name: 'non-provisioning phase',
      member: { phase: 'active' },
    },
  ];

  for (const { name, member } of cases) {
    const f = fixture();
    f.spawn('spawn-5', DESC, 7);
    f.spawnResult('spawn-5', 7);
    f.member({ id: 'child-e', description: DESC, ...member });
    assert.equal(assignments(f).length, 0, name);
  }

  const bare = fixture();
  bare.spawn('spawn-6', DESC, 8);
  bare.spawnResult('spawn-6', 8);
  assert.equal(
    assignments(bare).length,
    0,
    'a spawn tool result alone must not create an assignment',
  );
});

test('existing subagent spawn delegation is unchanged', () => {
  const f = fixture();
  f.event('tool/call', {
    turn: 1,
    step: 1,
    callId: 'spawn-classic',
    name: 'subagent',
    arguments: JSON.stringify({ description: 'Inspect ownership' }),
  });
  f.event('tool/result', {
    turn: 1,
    step: 1,
    message: {
      toolCallId: 'spawn-classic',
      content: [{ type: 'text', text: 'started subagent child-classic' }],
    },
  });

  assert.deepEqual(assignments(f).map(choose), [
    {
      parentSessionId: 'root',
      parentCardId: 'outcome:1',
      parentTurn: 1,
      childSessionId: 'child-classic',
      kind: 'spawn',
      label: 'Inspect ownership',
      status: 'accepted',
    },
  ]);
});

test('projection state version is bumped to 9 in both initState and host registration', async () => {
  assert.equal(initState({ id: 'root' }).version, 9);

  let definition;
  const table = {
    get: () => undefined,
    entries: () => new Map().entries(),
    put: async () => {},
    delete: async () => {},
  };
  const ctx = {
    storageDomain: {
      open: async () => ({ table: () => table, close: async () => {} }),
    },
    effect: (fn) => {
      fn();
      return async () => {};
    },
    sessionProjections: {
      register: (value) => {
        definition = value;
      },
      onChanged: () => {},
      stateOf: () => undefined,
    },
    sessions: { list: () => [], get: () => undefined },
    connection: { fetch: { register: () => () => {} } },
    inject: (_names, fn) => fn({ tools: { register: () => () => {} } }),
    on: () => {},
    get: () => undefined,
    llm: {},
  };

  await apply(ctx, Config.parse({ summaries: false }));

  assert.ok(definition, 'host must register the activity projection');
  assert.equal(definition.key, 'agentActivityIntelligence');
  assert.equal(definition.stateVersion, 9);
});
