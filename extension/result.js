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

  function openPanel({ claim, level, html, css, theme, autoStart = false }) {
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
    const verdicts = { supported: '证据支持', contradicted: '与证据不符', mixed: '证据不一致', insufficient_evidence: '证据不足' };
    const grades = { high: '高', moderate: '中', low: '低' };
    const stages = ['search', 'rank', 'judge'];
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
        const note = document.createElement('p');
        note.textContent = source.notes.join(' ');
        const rating = document.createElement('p');
        rating.textContent = '来源可靠性：' + grades[source.grade] + '。' + source.rationale;
        li.append(link(source, sourceLabel(source.id) + ' · ' + source.title), note, rating);
        return li;
      });
      $('reasons').replaceChildren(...reasons);
      $('sources').replaceChildren(...items);
      $('source-count').textContent = '证据来源（' + items.length + '）';
      $('details').hidden = !items.length;
      $('verdict').textContent = verdicts[result.verdict];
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
        '正在联网检索支持或反驳这项说法的材料…',
        '已找到 ' + event.count + ' 个来源，正在评估其可靠性…',
        '正在比对 ' + event.count + ' 个可用来源，形成核查结论…',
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
            else if (event.type === 'error') failed(event.error);
            else if (event.type === 'result') {
              render(event.result);
              $('bar').value = 3;
              for (const step of steps) step.dataset.state = step.dataset.state === 'pending' ? 'skipped' : 'done';
              $('status').textContent = '核查已完成。';
              $('start').textContent = '重新核查';
              finish();
            }
          } catch { failed('暂时无法读取核查结果，请重试。'); }
        });
        connection.postMessage({ type: 'check', automatic: !e, claim, level: $('controls').elements.level.value });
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
