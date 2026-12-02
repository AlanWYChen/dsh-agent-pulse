import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

// Static React renderer: function components get independent hook calls and effects
// never run, so the snapshot shows exactly what the card would render.
function harness() {
  let definition;
  const registrations = [];
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children,
    }),
    Fragment: 'fragment',
    useState: (initial) => [
      typeof initial === 'function' ? initial() : initial,
      () => {},
    ],
    useRef: (initial) => ({ current: initial }),
    useEffect: () => {},
  };
  vm.runInNewContext(
    readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'),
    {
      window: {
        __ModuleLoader__: {
          load: (value) => {
            definition = value;
          },
        },
      },
      AbortController,
      URL,
    },
  );
  const plugin = definition.factory((name) =>
    name === 'react' ? React : { TextShimmer: 'TextShimmer' },
  );
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (key) => key },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTab: () => {}, openResource: () => {} },
    slots: {
      inject: (_, fn) => fn(),
      register: (options, Component) => {
        registrations.push({ options, Component });
        return () => {};
      },
    },
    connection: { rpc: { call: () => new Promise(() => {}) } },
  });
  const body = registrations.find(
    (row) =>
      row.options.name === 'sidebar.right.pane.tab' &&
      row.options.key === '@local/dsh-agent-activity-intelligence',
  );
  function expand(node) {
    if (Array.isArray(node)) return node.map(expand);
    if (node == null || typeof node !== 'object') return node;
    if (typeof node.type === 'function')
      return expand(node.type({ ...node.props, children: node.children }));
    return { ...node, children: node.children.map(expand) };
  }
  return (cards, children = []) =>
    expand(
      body.Component({
        ...body.options.inject('root', {}),
        sessionId: 'root',
        t: (key) => key,
        useProjection: () => ({ cards }),
        useSessions: (selector) =>
          selector({
            projectionsBySession: Object.fromEntries(
              children.map((child) => [
                child.sessionId,
                {
                  values: { agentActivityIntelligence: { cards: child.cards } },
                },
              ]),
            ),
            byId: Object.fromEntries(
              children.map((child) => [
                child.sessionId,
                { id: child.sessionId, parentId: 'root' },
              ]),
            ),
          }),
        useTabInfo: () => ({ tab: { visible: true } }),
      }),
    );
}

function walk(node, predicate, result = []) {
  if (!node || typeof node !== 'object') return result;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, predicate, result));
    return result;
  }
  if (predicate(node)) result.push(node);
  walk(node.children, predicate, result);
  return result;
}

const text = (node) =>
  node == null || node === false
    ? ''
    : typeof node === 'object'
      ? (Array.isArray(node) ? node : node.children || []).map(text).join('')
      : String(node);

const card = (id, time, extra = {}) => ({
  id,
  category: 'outcome',
  title: id,
  summary: `${id} summary`,
  status: 'completed',
  summaryStatus: 'ready',
  time,
  verification: { status: 'not-run' },
  files: [],
  testRuns: [],
  ...extra,
});

const task = (id, label, cards, extra = {}) => ({
  id,
  label,
  sessionId: 'worker',
  cards,
  status: 'completed',
  attribution: 'linked',
  ...extra,
});

const outerSubtasks = (tree) =>
  walk(
    tree,
    (node) =>
      node.type === 'details' &&
      String(node.props?.className || '').includes('aai-subtasks'),
  )[0];

const summaryText = (details) =>
  text((details.children || []).find((node) => node?.type === 'summary'));

test('outer subtask summary reports group count plus distinct contained outcome cards', () => {
  const owner = card('owner', 1000, {
    subtasks: [
      task('linked', 'Linked task', [card('c1', 1100), card('c2', 1200)]),
    ],
  });
  const tree = harness()(
    [owner],
    [
      {
        sessionId: 'inferred-worker',
        cards: [card('i1', 1100), card('i2', 1200), card('i3', 1300)],
      },
    ],
  );

  const details = outerSubtasks(tree);
  assert.ok(details, 'the outer subtasks disclosure must render');
  assert.equal(
    summaryText(details),
    'subtasks (2) · 5 outcomes',
    'one linked task plus one inferred group contains five cards',
  );
});

test('unlinked groups count toward the group total but contribute no contained cards', () => {
  const owner = card('owner', 1000, {
    subtasks: [
      task('linked', 'Linked task', [card('c1', 1100)]),
      task('unlinked', 'Missing worker', [], {
        sessionId: 'nowhere',
        status: 'unavailable',
        attribution: 'unavailable',
      }),
    ],
  });
  const tree = harness()([owner]);

  const summary = summaryText(outerSubtasks(tree));
  assert.equal(summary, 'subtasks (2) · 1 outcome');
});

test('cardCount counts repeated child cards once', () => {
  const owner = card('owner', 1000, {
    subtasks: [
      task('first', 'First linked task', [card('c1', 1100)]),
      task('second', 'Second linked task', [card('c1', 1100)]),
    ],
  });
  const tree = harness()([owner]);

  assert.equal(
    summaryText(outerSubtasks(tree)),
    'subtasks (2) · 1 outcome',
    'the same child card referenced twice counts once',
  );
});

test('subtask summary omits the card suffix when no outcome cards are contained', () => {
  const owner = card('owner', 1000, {
    subtasks: [
      task('unlinked', 'Missing worker', [], {
        sessionId: 'nowhere',
        status: 'unavailable',
        attribution: 'unavailable',
      }),
    ],
  });
  const tree = harness()([owner]);

  assert.equal(summaryText(outerSubtasks(tree)), 'subtask (1)');
});
