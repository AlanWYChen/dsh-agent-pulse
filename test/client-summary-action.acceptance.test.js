import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

// Hook-aware static renderer: each mounted Card owns its useState/useRef/useEffect
// slots, matching the harness conventions in test/client.test.js.
function setup(rpc = () => new Promise(() => {})) {
  let definition;
  const registrations = [];
  let hookScope = null;
  let stateIndex = 0,
    refIndex = 0;
  const states = [],
    refs = [];
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children,
    }),
    Fragment: 'fragment',

    useState: (initial) => {
      const scope = hookScope;
      const values = scope ? scope.states : states;
      const index = scope ? scope.stateIndex++ : stateIndex++;
      if (!(index in values))
        values[index] = typeof initial === 'function' ? initial() : initial;

      return [
        values[index],
        (value) => {
          values[index] =
            typeof value === 'function' ? value(values[index]) : value;
        },
      ];
    },

    useRef: (initial) => {
      const scope = hookScope;
      const values = scope ? scope.refs : refs;
      const index = scope ? scope.refIndex++ : refIndex++;

      return (values[index] ||= { current: initial });
    },

    useEffect: (fn, deps) => {
      if (!hookScope) return;
      const scope = hookScope;
      const index = scope.effectIndex++;
      const old = scope.effects[index];
      if (
        !old ||
        !deps ||
        deps.some((value, i) => !Object.is(value, old.deps[i]))
      ) {
        scope.pending.push(() => {
          old?.cleanup?.();
          scope.effects[index] = { deps, cleanup: fn() };
        });
      }
    },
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
  const ctx = {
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
    connection: { rpc: { call: (...args) => rpc(...args) } },
  };
  definition
    .factory((name) =>
      name === 'react' ? React : { TextShimmer: 'TextShimmer' },
    )
    .apply(ctx);

  const body = registrations.find(
    (row) =>
      row.options.name === 'sidebar.right.pane.tab' &&
      row.options.key === '@local/dsh-agent-activity-intelligence',
  );

  const render = (overrides = {}) =>
    body.Component({
      sessionId: 'root',
      useProjection: () => ({ cards: [] }),
      useSessions: (selector) =>
        selector({ projectionsBySession: {}, byId: {} }),
      useTabInfo: () => ({ tab: { visible: true } }),
      ...body.options.inject('root', {}),
      t: (key) => key,
      ...overrides,
    });

  const mountCard = (card) => {
    const element = visit(
      render({ useProjection: () => ({ cards: [card] }) }),
      (node) => typeof node.type === 'function' && node.props.card,
    )[0];
    const scope = { states: [], refs: [], effects: [], pending: [] };
    let props = { ...element.props };

    return {
      render(next = {}) {
        props = { ...props, ...next };
        scope.stateIndex = scope.refIndex = scope.effectIndex = 0;
        hookScope = scope;
        let tree;
        try {
          tree = element.type(props);
        } finally {
          hookScope = null;
        }
        scope.pending.splice(0).forEach((effect) => effect());

        return tree;
      },

      unmount() {
        scope.effects.forEach((effect) => effect.cleanup?.());
      },
    };
  };

  return { mountCard };
}

function visit(node, predicate, result = []) {
  if (node == null || typeof node !== 'object') return result;
  if (Array.isArray(node)) {
    node.forEach((item) => visit(item, predicate, result));
    return result;
  }
  if (predicate(node)) result.push(node);
  visit(node.children, predicate, result);

  return result;
}

const text = (node) =>
  node == null || node === false
    ? ''
    : typeof node === 'object'
      ? (Array.isArray(node) ? node : node.children || []).map(text).join('')
      : String(node);

const fileButton = (tree, label) =>
  visit(tree, (node) => node.type === 'button' && text(node) === label)[0];

const summaryCard = (overrides = {}) => ({
  id: 'card-1',
  category: 'outcome',
  title: 'No edits recorded in this turn',
  summary: 'No file edits were recorded directly in this outcome.',
  summaryStatus: 'ready',
  summarySource: 'unavailable',
  status: 'completed',
  verification: { status: 'not-run' },
  files: [],
  testRuns: [],
  summaryUpdatedAt: 100,
  ...overrides,
});

test('terminal insufficient/rejected/reported results are accepted, shown, and not alerts', async () => {
  for (const status of ['insufficient', 'rejected', 'reported']) {
    const reason = `Server terminal reason for ${status}`;
    const s = setup(() =>
      Promise.resolve({ ok: true, value: { status, reason } }),
    );
    const card = s.mountCard(summaryCard());
    await fileButton(card.render(), 'refreshSummary').props.onClick();
    const tree = card.render();

    assert.equal(
      visit(tree, (node) => node.props.role === 'alert').length,
      0,
      `${status} is a terminal result, not a request error`,
    );
    assert.match(
      text(tree),
      new RegExp(reason),
      `${status} must display the server-provided reason`,
    );
    assert.equal(
      fileButton(tree, 'refreshSummary').props.disabled,
      false,
      `${status} must leave the summary action enabled`,
    );
    card.unmount();
  }
});

test('a new summaryUpdatedAt clears a queued pending action without changing the narrative', async () => {
  const s = setup(() =>
    Promise.resolve({ ok: true, value: { status: 'queued' } }),
  );
  const card = s.mountCard(summaryCard());
  await fileButton(card.render(), 'refreshSummary').props.onClick();

  let tree = card.render();
  assert.equal(fileButton(tree, 'refreshSummary').props.disabled, true);
  assert.match(text(tree), /pending/);

  tree = card.render({ card: summaryCard({ summaryUpdatedAt: 101 }) });
  assert.equal(
    fileButton(tree, 'refreshSummary').props.disabled,
    false,
    'a newer summary revision means the pending action has completed',
  );
  assert.doesNotMatch(text(tree), /pending/);
  card.unmount();
});

test('an unchanged summaryUpdatedAt keeps the queued pending action', async () => {
  const s = setup(() =>
    Promise.resolve({ ok: true, value: { status: 'queued' } }),
  );
  const card = s.mountCard(summaryCard());
  await fileButton(card.render(), 'refreshSummary').props.onClick();

  const tree = card.render({ card: summaryCard({ summaryUpdatedAt: 100 }) });
  assert.equal(fileButton(tree, 'refreshSummary').props.disabled, true);
  assert.match(text(tree), /pending/);
  card.unmount();
});
