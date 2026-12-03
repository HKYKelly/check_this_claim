(() => {
  if (globalThis.claimSelectionWatcher) return;
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  let pending, timer, dragging = false, armed = false;
  const editable = el => el?.isContentEditable || el?.closest?.('input, textarea, [role="textbox"]');
  const insidePanel = el => el && el === globalThis.claimCheckPanel;
  function selection() {
    if (!armed || dragging || document.hidden || !document.hasFocus() ||
        editable(document.activeElement) || insidePanel(document.activeElement)) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    for (const node of [range.startContainer, range.endContainer]) {
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (editable(el) || insidePanel(el) || el?.getRootNode() !== document) return;
    }
    const text = sel.toString().trim();
    if (text && text.length <= 4000) return {
      text, start: range.startContainer, end: range.endContainer,
      from: range.startOffset, to: range.endOffset,
    };
  }

  function same(a, b) {
    return a && b && a.text === b.text && a.start === b.start && a.end === b.end &&
      a.from === b.from && a.to === b.to;
  }
  function cancel() {
    clearTimeout(timer);
    pending = undefined;
  }
  function disarm() {
    armed = dragging = false;
    cancel();
  }
  function schedule() {
    const current = selection();
    if (same(current, pending)) return;
    cancel();
    if (!current) return;
    pending = current;
    timer = setTimeout(async () => {
      if (pending !== current || !same(current, selection())) return;
      try {
        // Preparing the UI makes no model request. Check the range again after this async step.
        const config = await chrome.runtime.sendMessage({ type: 'prepare-auto' });
        if (!config?.html || pending !== current || !same(current, selection())) return;
        disarm();
        globalThis.openClaimPanel({ ...config, claim: current.text, context: globalThis.readClaimContext?.(current.text), autoStart: true });
      } catch { disarm(); }
    }, 2000);
  }

  document.addEventListener('pointerdown', event => {
    disarm();
    if (!event.isTrusted || event.button !== 0 || insidePanel(event.target) || editable(event.target)) return;
    armed = dragging = true;
  }, options);
  document.addEventListener('pointerup', event => {
    if (!event.isTrusted || !dragging) return;
    dragging = false;
    schedule();
  }, options);
  document.addEventListener('keydown', event => {
    const extendsSelection = event.shiftKey && /^(Arrow(Left|Right|Up|Down)|Home|End|Page(Up|Down))$/.test(event.key);
    if (!event.isTrusted || !extendsSelection || insidePanel(event.target) || editable(event.target)) { disarm(); return; }
    armed = true;
  }, options);
  document.addEventListener('selectionchange', schedule, options);
  document.addEventListener('pointercancel', disarm, options);
  document.addEventListener('contextmenu', disarm, options);
  document.addEventListener('visibilitychange', disarm, options);
  window.addEventListener('blur', disarm, { signal: listeners.signal });
  window.addEventListener('pagehide', disarm, options);

  function stop(message) {
    if (message.type !== 'stop-auto') return;
    disarm();
    listeners.abort();
    chrome.runtime.onMessage.removeListener(stop);
    delete globalThis.claimSelectionWatcher;
  }
  globalThis.claimSelectionWatcher = { disarm };
  chrome.runtime.onMessage.addListener(stop);
})();
