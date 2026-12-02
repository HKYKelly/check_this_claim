import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const resultJs = await readFile(new URL('../extension/result.js', import.meta.url), 'utf8');
const dashboardJs = await readFile(new URL('../backend/dashboard/app.js', import.meta.url), 'utf8');

function makeNode(tag = 'div', id = '') {
  const children = [];
  const listeners = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    id,
    children,
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {} },
    attributes: new Map(),
    setAttribute(k, v) { this.attributes.set(k, v); },
    addEventListener(type, fn) { listeners.set(type, fn); },
    append(...items) {
      for (const item of items) children.push(typeof item === 'string' ? { textContent: item } : item);
    },
    replaceChildren(...items) { children.splice(0, children.length, ...items); },
    get lastChild() { return children[children.length - 1]; },
    remove() {},
    focus() {},
    showPopover() {},
    set textContent(v) { this._text = String(v); },
    get textContent() { return this._text ?? children.map(c => c.textContent || '').join(''); },
  };
  return node;
}

test('extension result.js renders all 4 progress stages, warnings, subclaims, quotes, and split sources', () => {
  const ids = new Map([
    'close', 'selection', 'claim', 'context-indicator', 'controls', 'settings', 'start',
    'progress', 'bar', 'stages', 'activity', 'status', 'elapsed',
    'assessment', 'verdict', 'as-of', 'warnings', 'subclaims-box', 'subclaims',
    'reasons', 'limitations', 'details', 'source-count', 'sources',
    'filtered-details', 'filtered-count', 'filtered-sources',
  ].map(id => [id, makeNode('div', id)]));

  ids.get('stages').children.push(makeNode('li'), makeNode('li'), makeNode('li'), makeNode('li'));
  ids.get('controls').elements = { level: { value: 'mild' } };
  let onMsg;
  const sent = [];

  const sandbox = {
    URL,
    performance: { now: () => 0 },
    setInterval: () => 1,
    clearInterval() {},
    CSSStyleSheet: class { replaceSync() {} },
    window: { addEventListener() {}, removeEventListener() {} },
    document: {
      activeElement: null,
      documentElement: { append() {} },
      createElement: tag => makeNode(tag),
    },
    chrome: {
      runtime: {
        id: 'ext-id',
        onMessage: { addListener() {} },
        connect: () => ({
          onDisconnect: { addListener() {} },
          onMessage: { addListener(cb) { onMsg = cb; } },
          postMessage(msg) { sent.push(msg); },
          disconnect() {},
        }),
      },
    },
  };
  const originalCreate = sandbox.document.createElement;
  sandbox.document.createElement = tag => {
    const el = originalCreate(tag);
    el.attachShadow = () => ({
      adoptedStyleSheets: [],
      set innerHTML(_) {},
      getElementById: id => ids.get(id),
    });
    return el;
  };

  runInNewContext(resultJs, sandbox);
  sandbox.openClaimPanel({
    claim: 'Apollo 11 于 1969 年登月。',
    context: { pageUrl: 'https://example.com/post', pageTitle: '测试' },
    level: 'mild',
    html: '<main></main>',
    css: '',
    theme: {},
    autoStart: true,
  });

  assert.equal(sent[0].type, 'check');
  assert.equal(sent[0].context.pageUrl, 'https://example.com/post');
  onMsg({ type: 'progress', stage: 'triage' });
  onMsg({ type: 'progress', stage: 'search', round: 1 });
  onMsg({ type: 'progress', stage: 'search', round: 2 });
  onMsg({ type: 'progress', stage: 'rank', count: 2 });
  onMsg({ type: 'progress', stage: 'judge', count: 1 });
  onMsg({
    type: 'result',
    result: {
      verdict: 'partially_true',
      asOfDate: '2026-12-03',
      warnings: ['已自动排除当前网页自身链接，防止循环自证。'],
      subClaimResults: [{ id: 'C1', claim: '登月年份', verdict: 'supported', explanation: '确认 1969 年', sourceIds: ['S1'] }],
      reasons: [{
        explanation: '档案确认年份。',
        sourceIds: ['S1'],
        evidenceRefs: [{ sourceId: 'S1', quote: 'Apollo 11 landed in 1969', verified: true }],
      }],
      limitations: '仅核查登月年份。',
      sources: [
        {
          id: 'S1', url: 'https://nasa.gov/1', domain: 'nasa.gov', title: 'NASA 日志',
          publishedDate: '1999-07-20', grade: 'high', sourceType: 'primary_record', stance: 'supports',
          usedInJudgment: true, fullTextFetched: true, rawExcerpt: 'Apollo 11 landed in 1969.',
          fullText: 'Apollo 11 landed in 1969 full text.', zhSummary: '记载 1969 年登月。', rationale: '官方档案。',
        },
        {
          id: 'S2', url: 'https://spam.example/2', domain: 'spam.example', title: '无关帖子',
          publishedDate: null, grade: 'low', sourceType: 'derivative_or_social', stance: 'irrelevant',
          usedInJudgment: false, rawExcerpt: 'spam', zhSummary: '无关。', rationale: '低质帖子。',
        },
      ],
    },
  });

  assert.equal(ids.get('verdict').textContent, '部分属实 / 语境缺失');
  assert.equal(ids.get('sources').children.length, 1);
  assert.equal(ids.get('filtered-sources').children.length, 1);
  assert.match(ids.get('source-count').textContent, /已采信来源（1） · 已过滤 1/);
});

test('dashboard app.js renders 6-stage flow and handles snapshot/update SSE events', () => {
  const ids = new Map([
    'requests', 'flow', 'replay', 'run-id', 'current-claim', 'run-status',
    'model', 'level', 'duration', 'count', 'inspected', 'payload',
    'event-count', 'timeline', 'input-tab', 'output-tab', 'connection',
  ].map(id => [id, makeNode('div', id)]));
  ids.get('requests').add = opt => ids.get('requests').children.push(opt);

  const listeners = new Map();
  runInNewContext(dashboardJs, {
    URL,
    Option: function Option(text, value) { return { text, value }; },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    document: {
      getElementById: id => ids.get(id),
      createElement: tag => makeNode(tag),
    },
    EventSource: class {
      addEventListener(type, cb) { listeners.set(type, cb); }
    },
  });

  assert.equal(ids.get('flow').children.length, 6);
  const run = {
    id: '12345678-abcd',
    claim: '测试说法',
    level: 'mild',
    model: 'nemotron',
    started: Date.now() - 1000,
    ended: Date.now(),
    status: 'completed',
    events: [
      { stage: 'input', kind: 'output', at: Date.now(), data: { claim: '测试说法', level: 'mild', context: { pageTitle: '标题' } } },
      { stage: 'triage', kind: 'output', at: Date.now(), data: { claimType: 'factual', normalizedClaim: '测试说法', contextNote: '说明', subClaims: [{ id: 'C1', text: '测试', checkable: true, reason: '可核查' }] } },
      { stage: 'search', kind: 'output', at: Date.now(), data: { queries: ['q1'], sources: [], searchMeta: { succeededQueries: 1, totalQueries: 1, providersUsed: ['exa'], fullTextFetchedCount: 0 } } },
      { stage: 'rank', kind: 'output', at: Date.now(), data: { sources: [{ id: 'S1', url: 'https://example.org', title: '标题', grade: 'high', rationale: '好', notes: ['摘要'] }], eligibleIds: ['S1'] } },
      { stage: 'judge', kind: 'output', at: Date.now(), data: { verdict: 'supported', reasons: [{ explanation: '有效', sourceIds: ['S1'], evidenceRefs: [{ sourceId: 'S1', quote: 'q', verified: true }] }], limitations: '无' } },
      { stage: 'return', kind: 'completed', at: Date.now(), data: { verdict: 'supported', sources: [], reasons: [{ explanation: '有效', sourceIds: ['S1'] }] } },
    ],
  };
  listeners.get('snapshot')({ data: JSON.stringify([run]) });
  assert.equal(ids.get('run-id').textContent, '#12345678');
  assert.equal(ids.get('count').textContent, '1 / 1');
});
