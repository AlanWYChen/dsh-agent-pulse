import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

// Static React renderer: function components get independent hook calls and effects
// never run, so these tests exercise one deterministic snapshot of the card tree.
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
  return (cards) =>
    expand(
      body.Component({
        ...body.options.inject('root', {}),
        sessionId: 'root',
        t: (key) => key,
        useProjection: () => ({ cards }),
        useSessions: (selector) =>
          selector({ projectionsBySession: {}, byId: {} }),
        useTabInfo: () => ({ tab: { visible: true } }),
      }),
    );
}

function walk(node, result = []) {
  if (!node || typeof node !== 'object') return result;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, result));
    return result;
  }
  result.push(node);
  walk(node.children, result);
  return result;
}

const text = (node) =>
  node == null || node === false
    ? ''
    : typeof node === 'object'
      ? (Array.isArray(node) ? node : node.children || []).map(text).join('')
      : String(node);

const baseCard = (id, title, extra = {}) => ({
  id,
  category: 'outcome',
  title,
  summary: 'Coordinator-provided summary text.',
  summaryStatus: 'ready',
  status: 'completed',
  time: 1000,
  verification: { status: 'not-run' },
  files: [],
  testRuns: [],
  ...extra,
});

const run = {
  id: 'run-1',
  sessionId: 'root',
  callSeq: 1,
  startedAt: 1000,
  executionStatus: 'completed',
  resultStatus: 'passed',
  counts: { passed: 1, failed: 0, skipped: 0 },
};

const subtask = {
  id: 'task-1',
  label: 'Linked task',
  sessionId: 'worker',
  cards: [baseCard('child-1', 'Child result', { time: 1100 })],
  status: 'completed',
  attribution: 'linked',
};

const statusParagraphs = (tree) =>
  walk(tree).filter(
    (node) => node.type === 'p' && node.props?.role === 'status',
  );

const indexOfDetails = (tree, className) =>
  walk(tree).findIndex(
    (node) =>
      node.type === 'details' &&
      String(node.props?.className || '').includes(className),
  );

test('insufficient, pending, and unavailable cards add no duplicate card-level status paragraph', () => {
  const messages = {
    insufficient: {
      title: 'Behavior summary unavailable',
      summary:
        'There is not enough supported context for a useful description yet.',
    },
    pending: {
      title: 'Summarizing behavior changes',
      summary:
        'A behavior-level description is being prepared from the recorded changes.',
    },
    unavailable: {
      title: 'Behavior summary unavailable',
      summary:
        'There is not enough supported context for a useful description yet.',
    },
  };

  for (const status of Object.keys(messages)) {
    const tree = harness()([
      baseCard('owner', 'Owner', {
        summaryStatus: status,
        title: messages[status].title,
        summary: messages[status].summary,
        testRuns: [run],
        subtasks: [subtask],
      }),
    ]);
    assert.equal(
      statusParagraphs(tree).length,
      0,
      `${status} must not render an extra card-level status paragraph; the title/summary already carry the message`,
    );
    assert.match(text(tree), new RegExp(messages[status].title.slice(0, 20)));
  }
});

test('failed and error summaries render one Summary failed paragraph before the test-run details', () => {
  for (const status of ['failed', 'error']) {
    const tree = harness()([
      baseCard('owner', 'Owner', {
        summaryStatus: status,
        title: 'Behavior summary unavailable',
        summary: 'The summary model could not describe this turn.',
        testRuns: [run],
        subtasks: [subtask],
      }),
    ]);
    const nodes = walk(tree);
    const failed = nodes.findIndex(
      (node) =>
        node.type === 'p' &&
        node.props?.role === 'status' &&
        text(node) === 'summaryFailed',
    );
    const history = indexOfDetails(tree, 'aai-test-history');
    const subtasks = indexOfDetails(tree, 'aai-subtasks');

    assert.ok(
      failed >= 0,
      `${status} must still show the Summary failed state`,
    );
    assert.equal(
      nodes.filter(
        (node) =>
          node.type === 'p' &&
          node.props?.role === 'status' &&
          text(node) === 'summaryFailed',
      ).length,
      1,
      `${status} must render exactly one Summary failed paragraph`,
    );
    assert.ok(history >= 0 && subtasks >= 0);
    assert.ok(
      failed < history,
      `${status}: Summary failed must precede the test-run details`,
    );
    const between = nodes.filter(
      (node, index) =>
        index > history &&
        index < subtasks &&
        node.type === 'p' &&
        node.props?.role === 'status',
    );
    assert.equal(
      between.length,
      0,
      `${status}: no card-level status paragraph may sit between test runs and subtasks`,
    );
  }
});

test('Refresh summary stays ahead of the test-run details for a ready card', () => {
  const tree = harness()([
    baseCard('owner', 'Owner', {
      title: 'Ready outcome',
      summaryStatus: 'ready',
      testRuns: [run],
      subtasks: [subtask],
    }),
  ]);
  const nodes = walk(tree);
  const refresh = nodes.findIndex(
    (node) => node.type === 'button' && text(node) === 'refreshSummary',
  );
  const history = indexOfDetails(tree, 'aai-test-history');

  assert.ok(refresh >= 0 && history >= 0);
  assert.ok(
    refresh < history,
    'the summary action must still precede the test-run separator',
  );
});
