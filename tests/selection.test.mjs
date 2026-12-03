import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const watcher = await readFile(new URL('../extension/selection.js', import.meta.url), 'utf8');

function page() {
  const handlers = new Map();
  const body = { getRootNode: () => document };
  const node = { nodeType: 3, parentElement: body };
  const range = { startContainer: node, endContainer: node, startOffset: 0, endOffset: 4 };
  const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => '测试原文' };
  const document = { addEventListener: (type, cb) => handlers.set(type, cb), hasFocus: () => true,
    activeElement: body, getSelection: () => selection };
  let alarm, complete;
  const opened = [];
  runInNewContext(watcher, {
    document, window: { addEventListener() {} }, AbortController,
    chrome: { runtime: { onMessage: { addListener() {} },
      sendMessage: () => new Promise(resolve => { complete = resolve; }) } },
    readClaimContext: claim => ({ before: '前文' + claim }),
    openClaimPanel: args => opened.push(args),
    clearTimeout: () => { alarm = undefined; },
    setTimeout: (cb, ms) => { assert.equal(ms, 2000); alarm = cb; return 1; },
  });
  const fire = type => handlers.get(type)({ target: body, button: 0, isTrusted: true });
  return { range, selection, opened, fire, timer: () => alarm, ready: () => complete({ html: '<main></main>' }) };
}

test('starts once after release and a stable range, even with repeated selectionchange', async () => {
  const p = page();
  p.fire('pointerdown');
  p.fire('selectionchange');
  assert.equal(p.timer(), undefined);
  p.fire('pointerup');
  const alarm = p.timer();
  p.fire('selectionchange');
  assert.equal(p.timer(), alarm);
  const pending = alarm();
  p.ready();
  await pending;
  assert.equal(p.opened.length, 1);
  assert.equal(p.opened[0].autoStart, true);
  assert.equal(p.opened[0].context.before, '前文测试原文');
  p.fire('selectionchange');
  assert.equal(p.timer(), undefined);
});

test('clearing a selection during the dwell cancels the timer', () => {
  const p = page();
  p.fire('pointerdown');
  p.fire('pointerup');
  assert.ok(p.timer());
  p.selection.isCollapsed = true;
  p.fire('selectionchange');
  assert.equal(p.timer(), undefined);
});

test('moving to identical text at a different location during async preparation invalidates the check', async () => {
  const p = page();
  p.fire('pointerdown');
  p.fire('pointerup');
  const pending = p.timer()();
  p.range.startOffset = 10;
  p.range.endOffset = 14;
  p.ready();
  await pending;
  assert.equal(p.opened.length, 0);
});
