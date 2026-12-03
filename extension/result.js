(() => {
  if (globalThis.claimPanelInstalled) return;
  globalThis.claimPanelInstalled = true;
  let closeCurrent;
  globalThis.openClaimPanel = message => {
    globalThis.claimSelectionWatcher?.disarm();
    closeCurrent?.();
    closeCurrent = openPanel(message);
  };
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || message.type !== 'open-panel') return;
    globalThis.openClaimPanel(message);
    reply({ opened: true });
  });

  function openPanel({ claim, context, level, html, css, theme, autoStart = false }) {
    const previousFocus = document.activeElement;
    const host = document.createElement('div');
    globalThis.claimCheckPanel = host;
    for (const [name, value] of Object.entries(theme)) host.style.setProperty(name, value, 'important');
    host.lang = 'zh-CN';
    host.dir = 'ltr';
    host.popover = 'manual';
    host.setAttribute('role', 'dialog');
    host.setAttribute('aria-label', '核查这条说法');
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    // Only the packaged template is parsed. Page text and results use textContent.
    root.innerHTML = html;
    document.documentElement.append(host);
    host.showPopover();
    const $ = id => root.getElementById(id);
    const verdicts = { supported: '证据支持', contradicted: '与证据不符', mixed: '部分支持或证据有分歧', insufficient_evidence: '证据不足' };
    const selection = { eligible: '进入判定', irrelevant: '未找到相关摘录', limit: '超过本档判读条数', unavailable: '验证未完成' };
    const stages = ['rephrase', 'search', 'gather', 'validate', 'filter', 'judge'];
    const steps = [...$('stages').children];
    const sourceLabel = id => '来源' + id.slice(1);

    function link(source, label) {
      const url = new URL(source.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error();
      const a = document.createElement('a');
      a.href = url.href;
      a.textContent = label;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return a;
    }

    function render(result) {
      if (!Object.hasOwn(verdicts, result.verdict) || !result.reasons?.length || !Array.isArray(result.sources)) throw Error();
      const byId = new Map(result.sources.map(s => [s.id, s]));
      const reasons = result.reasons.map(reason => {
        const p = document.createElement('p');
        p.textContent = reason.explanation;
        for (const id of new Set(reason.sourceIds)) p.append(' ', link(byId.get(id), '〔' + sourceLabel(id) + '〕'));
        return p;
      });
      const items = result.sources.map(source => {
        const li = document.createElement('li');
        li.append(link(source, sourceLabel(source.id) + ' · ' + source.title));
        const detail = document.createElement('p');
        detail.textContent = selection[source.selection];
        li.append(detail);
        for (const passage of source.passages || []) {
          const note = document.createElement('p');
          note.textContent = passage.question + ' · ' + passage.summary;
          const quote = document.createElement('p');
          quote.textContent = '“' + passage.quote + '”';
          li.append(note, quote);
          if (passage.url !== source.url) li.append(link(passage, '打开引文出处'));
        }
        return li;
      });
      $('reasons').replaceChildren(...reasons);
      $('sources').replaceChildren(...items);
      $('source-count').textContent = '证据来源（' + items.length + '）';
      $('details').hidden = !items.length;
      $('verdict').textContent = verdicts[result.verdict];
      const selected = result.sources.filter(s => s.selection === 'eligible').length;
      const failed = result.searches.filter(s => s.failed).length;
      $('score').textContent = '核查说法：' + result.statement + ' · ' + selected + ' 个来源进入判定' +
        (failed ? '；' + failed + ' 个问题检索失败' : '') +
        (result.validationFailures.length ? '；' + result.validationFailures.length + ' 个问题验证未完成' : '');
      $('verdict').dataset.value = result.verdict;
      $('assessment').hidden = false;
    }

    function progress(event) {
      const index = stages.indexOf(event.stage);
      if (index < 0) throw Error();
      $('progress').hidden = false;
      $('bar').value = index;
      steps.forEach((li, i) => li.dataset.state = i < index ? 'done' : i === index ? 'active' : 'pending');
      $('status').textContent = [
        '正在结合选区上下文补全说法并拟定问题…',
        '正在并行检索 ' + event.count + ' 个问题…',
        '正在合并 ' + event.count + ' 条命中中的重复记录…',
        '正在逐个问题核对 ' + event.count + ' 个来源的摘录…',
        '正在从 ' + event.count + ' 个来源中选取相关证据…',
        '正在依据 ' + event.count + ' 个来源的原文判断说法…',
      ][index];
    }


    let port;
    let timer;
    function finish() {
      clearInterval(timer);
      const oldPort = port;
      port = undefined;
      oldPort?.disconnect();
      $('activity').classList.remove('running');
      $('elapsed').textContent = '';
      $('start').disabled = $('settings').disabled = false;
    }

    function failed(message) {
      finish();
      $('status').textContent = message;
      for (const step of steps) if (step.dataset.state === 'active') step.dataset.state = 'stopped';
      $('start').textContent = '重试';
    }

    function check(e) {
      e?.preventDefault();
      if ($('start').disabled) return;
      $('start').disabled = $('settings').disabled = true;
      $('start').textContent = '核查中';
      $('assessment').hidden = $('progress').hidden = true;
      $('status').textContent = '正在连接本地后台…';
      $('activity').classList.add('running');
      const started = performance.now();
      $('elapsed').textContent = '已用时 0 秒';
      let lastPing = started;
      timer = setInterval(() => {
        const now = performance.now();
        const seconds = Math.floor((now - started) / 1000);
        const minutes = Math.floor(seconds / 60);
        $('elapsed').textContent = '已用时 ' + (minutes ? minutes + ' 分 ' : '') + seconds % 60 + ' 秒';
        // Keep the extension worker awake while waiting between backend events.
        if (port && now - lastPing >= 20000) {
          lastPing = now;
          try { port.postMessage({ type: 'waiting' }); } catch { failed('连接已中断，请重试。'); }
        }
      }, 1000);
      try {
        const connection = chrome.runtime.connect({ name: 'check-claim' });
        port = connection;
        connection.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          if (port === connection) failed('后台连接已中断，请重试。');
        });
        connection.onMessage.addListener(event => {
          if (port !== connection) return;
          try {
            if (event.type === 'progress') progress(event);
            else if (event.type === 'detail') $('status').textContent = '核查中 · ' + event.message;
            else if (event.type === 'error') failed(event.error);
            else if (event.type === 'result') {
              render(event.result);
              $('bar').value = stages.length;
              for (const step of steps) step.dataset.state = step.dataset.state === 'pending' ? 'skipped' : 'done';
              $('status').textContent = '核查已完成。';
              $('start').textContent = '重新核查';
              finish();
            }
          } catch { failed('暂时无法读取核查结果，请重试。'); }
        });
        connection.postMessage({ type: 'check', automatic: !e, claim, context, level: $('controls').elements.level.value });
      } catch { failed('连接已中断，请重新打开浮窗。'); }
    }

    function close() {
      finish();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pagehide', close);
      const restoreFocus = document.activeElement === host;
      host.remove();
      globalThis.claimCheckPanel = undefined;
      if (restoreFocus && previousFocus?.isConnected) previousFocus.focus?.({ preventScroll: true });
      closeCurrent = undefined;
    }

    function onKey(event) {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }

    $('close').addEventListener('click', close);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pagehide', close, { once: true });
    $('controls').addEventListener('submit', check);
    if (claim && claim.length <= 4000) {
      $('claim').textContent = claim;
      if (context) {
        $('context-text').textContent = [['网页标题', context.title], ['前文', context.before], ['后文', context.after]]
          .filter(([, value]) => value).map(([label, value]) => label + '：' + value).join('\n');
        $('context').hidden = false;
      }
      $('controls').elements.level.value = ['light', 'mild', 'heavy'].includes(level) ? level : 'mild';
      $('selection').hidden = $('controls').hidden = false;
    } else {
      $('status').textContent = '请选择一条不超过四千字的说法。';
    }
    if (autoStart) check();
    else $('close').focus({ preventScroll: true });
    return close;
  }
})();
