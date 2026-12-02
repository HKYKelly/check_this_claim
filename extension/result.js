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

  function openPanel({ claim, context = null, level, html, css, theme, autoStart = false }) {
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

    const verdicts = {
      supported: '证据支持',
      contradicted: '与证据不符',
      partially_true: '部分属实 / 语境缺失',
      conflicting_evidence: '权威证据存在分歧',
      mixed: '证据不一致',
      insufficient_evidence: '证据不足',
      non_factual: '非可核查事实',
    };
    const grades = { high: '高', moderate: '中', low: '低' };
    const sourceTypes = {
      primary_record: '一手记录',
      independent_reporting: '独立报道',
      interested_party: '利益相关方',
      derivative_or_social: '转载/社媒',
    };
    const stances = {
      supports: '支持',
      refutes: '反驳',
      mixed: '有保留',
      contextualizes: '补充背景',
      irrelevant: '无关',
    };
    const stages = ['triage', 'search', 'rank', 'judge'];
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

    function renderSourceItem(source) {
      const li = document.createElement('li');
      li.className = 'source-item';

      const header = document.createElement('div');
      header.className = 'source-head';
      header.append(link(source, sourceLabel(source.id) + ' · ' + (source.title || source.rawTitle || source.domain || '未命名来源')));

      const metaParts = [];
      if (source.domain) metaParts.push(source.domain);
      metaParts.push(source.publishedDate ? '日期：' + source.publishedDate : '日期未知');
      if (source.grade) metaParts.push('可靠性：' + (grades[source.grade] || source.grade));
      if (source.sourceType) metaParts.push(sourceTypes[source.sourceType] || source.sourceType);
      if (source.stance) metaParts.push('立场：' + (stances[source.stance] || source.stance));
      if (source.fullTextFetched) metaParts.push('已核对正文');
      const meta = document.createElement('p');
      meta.className = 'meta-line';
      meta.textContent = metaParts.join(' · ');

      const note = document.createElement('p');
      note.textContent = source.zhSummary || source.notes?.join(' ') || '';

      li.append(header, meta, note);
      if (source.rationale) {
        const rating = document.createElement('p');
        rating.className = 'rationale-line';
        rating.textContent = '评估依据：' + source.rationale;
        li.append(rating);
      }

      const rawText = source.fullText || source.rawExcerpt;
      if (rawText) {
        const box = document.createElement('details');
        box.className = 'excerpt-box';
        const sum = document.createElement('summary');
        sum.textContent = source.fullText ? '查看原始摘录与正文窗口' : '查看检索原始摘录';
        const pre = document.createElement('pre');
        pre.className = 'raw-excerpt';
        pre.textContent = rawText;
        box.append(sum, pre);
        li.append(box);
      }
      return li;
    }

    function render(result) {
      if (!Object.hasOwn(verdicts, result.verdict) || !result.reasons?.length || !Array.isArray(result.sources)) throw Error();
      const byId = new Map(result.sources.map(s => [s.id, s]));

      $('verdict').textContent = verdicts[result.verdict];
      $('verdict').dataset.value = result.verdict;
      $('as-of').textContent = result.asOfDate ? '基准日：' + result.asOfDate : '';

      const warningsList = (result.warnings || []).map(text => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      });
      $('warnings').replaceChildren(...warningsList);
      $('warnings').hidden = !warningsList.length;

      const subClaimNodes = (result.subClaimResults || []).map(item => {
        const li = document.createElement('li');
        const head = document.createElement('strong');
        head.textContent = `${item.id}（${verdicts[item.verdict] || item.verdict}）：`;
        const claimSpan = document.createElement('span');
        claimSpan.textContent = item.claim + ' — ' + item.explanation;
        li.append(head, claimSpan);
        for (const id of new Set(item.sourceIds || [])) {
          if (byId.has(id)) li.append(' ', link(byId.get(id), '〔' + sourceLabel(id) + '〕'));
        }
        return li;
      });
      $('subclaims').replaceChildren(...subClaimNodes);
      $('subclaims-box').hidden = !subClaimNodes.length;

      const reasons = result.reasons.map(reason => {
        const wrap = document.createElement('div');
        wrap.className = 'reason-block';
        const p = document.createElement('p');
        p.textContent = reason.explanation;
        for (const id of new Set(reason.sourceIds || [])) {
          if (byId.has(id)) p.append(' ', link(byId.get(id), '〔' + sourceLabel(id) + '〕'));
        }
        wrap.append(p);

        const refs = (reason.evidenceRefs || []).filter(ref => ref.quote && byId.has(ref.sourceId));
        for (const ref of refs) {
          const q = document.createElement('blockquote');
          q.className = 'quote-ref';
          q.textContent = `「${ref.quote}」`;
          const badge = document.createElement('span');
          badge.className = ref.verified ? 'quote-badge verified' : 'quote-badge unverified';
          badge.textContent = ` · ${sourceLabel(ref.sourceId)}（${ref.verified ? '原文已核对' : '措辞存在差异'}）`;
          q.append(badge);
          wrap.append(q);
        }
        return wrap;
      });
      $('reasons').replaceChildren(...reasons);

      if (result.limitations) {
        $('limitations').textContent = '局限与边界：' + result.limitations;
        $('limitations').hidden = false;
      } else {
        $('limitations').hidden = true;
      }

      const usedSources = result.sources.filter(s => s.usedInJudgment === true || (s.usedInJudgment === undefined && s.grade !== 'low' && s.stance !== 'irrelevant'));
      const filteredSources = result.sources.filter(s => !usedSources.includes(s));

      $('sources').replaceChildren(...usedSources.map(renderSourceItem));
      $('sources').hidden = !usedSources.length;
      $('filtered-sources').replaceChildren(...filteredSources.map(renderSourceItem));

      if (usedSources.length) {
        $('source-count').textContent = `已采信来源（${usedSources.length}）` + (filteredSources.length ? ` · 已过滤 ${filteredSources.length}` : '');
      } else {
        $('source-count').textContent = `已采信来源（0） · 已过滤 ${filteredSources.length}`;
      }
      $('filtered-count').textContent = `已过滤或未采信来源（${filteredSources.length}）`;
      $('filtered-details').hidden = !filteredSources.length;
      $('filtered-details').open = !usedSources.length && filteredSources.length > 0;
      $('details').hidden = !result.sources.length;
      $('assessment').hidden = false;
    }

    function progress(event) {
      const index = stages.indexOf(event.stage);
      if (index < 0) throw Error();
      $('progress').hidden = false;
      const effectiveIndex = event.stage === 'search' && event.round === 2 ? Math.max(index, Number($('bar').value) || 0) : index;
      $('bar').value = effectiveIndex;
      steps.forEach((li, i) => li.dataset.state = i < effectiveIndex ? 'done' : i === effectiveIndex ? 'active' : 'pending');
      if (event.stage === 'triage') {
        $('status').textContent = '正在拆解说法结构并识别可核查性…';
      } else if (event.stage === 'search') {
        $('status').textContent = event.round === 2
          ? '正在进行补充溯源检索（查找一手出处或反证）…'
          : '正在联网检索一手记录与相反证据…';
      } else if (event.stage === 'rank') {
        $('status').textContent = '已找到 ' + event.count + ' 个候选来源，正在评估可靠性与独立性…';
      } else {
        $('status').textContent = '正在比对 ' + event.count + ' 个可用来源并核验原文引证…';
      }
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
              $('bar').value = 4;
              for (const step of steps) step.dataset.state = step.dataset.state === 'pending' ? 'skipped' : 'done';
              $('status').textContent = '核查已完成。';
              $('start').textContent = '重新核查';
              finish();
            }
          } catch { failed('暂时无法读取核查结果，请重试。'); }
        });
        connection.postMessage({
          type: 'check',
          automatic: !e,
          claim,
          context,
          level: $('controls').elements.level.value,
        });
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
      if (context && (context.pageTitle || context.pageUrl || context.surroundingText)) {
        let hostLabel = '';
        try { if (context.pageUrl) hostLabel = new URL(context.pageUrl).hostname; } catch {}
        $('context-indicator').textContent = '已附带当前页面语境并自动防自证' + (hostLabel ? '（排除 ' + hostLabel + ' 原页）' : '');
        $('context-indicator').hidden = false;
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
