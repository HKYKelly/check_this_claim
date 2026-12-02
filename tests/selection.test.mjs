import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const watcher = await readFile(new URL('../extension/selection.js', import.meta.url), 'utf8');

function page({ shareContext = true, title = '测试网页', href = 'https://example.com/post', paragraph = '前文。测试原文。后文。' } = {}) {
  const handlers = new Map();
  const body = { getRootNode: () => document, innerText: paragraph };
  const node = { nodeType: 3, parentElement: body };
  const range = { startContainer: node, endContainer: node, startOffset: 0, endOffset: 4, commonAncestorContainer: node };
  const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => '测试原文' };
  const document = { addEventListener: (type, cb) => handlers.set(type, cb), hasFocus: () => true,
    activeElement: body, title, getSelection: () => selection };
  let alarm, complete;
  const opened = [];
  runInNewContext(watcher, {
    document, window: { addEventListener() {} }, location: { href }, AbortController,
    chrome: { runtime: { onMessage: { addListener() {} },
      sendMessage: () => new Promise(resolve => { complete = resolve; }) } },
    openClaimPanel: args => opened.push(args),
    clearTimeout: () => { alarm = undefined; },
    setTimeout: (cb, ms) => { assert.equal(ms, 2000); alarm = cb; return 1; },
  });
  const fire = type => handlers.get(type)({ target: body, button: 0, isTrusted: true });
  return { range, selection, opened, fire, timer: () => alarm, ready: () => complete({ html: '<main></main>', shareContext }) };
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
  assert.equal(p.opened[0].context.pageUrl, 'https://example.com/post');
  assert.equal(p.opened[0].context.pageTitle, '测试网页');
  assert.equal(p.opened[0].context.surroundingText, '前文。测试原文。后文。');
  p.fire('selectionchange');
  assert.equal(p.timer(), undefined);
});

test('respects shareContext=false by omitting page context', async () => {
  const p = page({ shareContext: false });
  p.fire('pointerdown');
  p.fire('pointerup');
  const pending = p.timer()();
  p.ready();
  await pending;
  assert.equal(p.opened.length, 1);
  assert.equal(p.opened[0].context, null);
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
