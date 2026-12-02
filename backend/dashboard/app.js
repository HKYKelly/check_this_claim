const $ = id => document.getElementById(id);
const stages = [
  ['input', '原文接入', '⌁'],
  ['triage', '主张拆解', '⌖'],
  ['search', '联网检索', '◎'],
  ['rank', '来源评估', '≋'],
  ['judge', '证据判定', '◇'],
  ['return', '结果回传', '↗'],
];
const names = Object.fromEntries(stages.map(([id, name]) => [id, name]));
const levels = { light: '轻度', mild: '中度', heavy: '深度' };
const claimTypes = {
  factual: '可核查事实',
  opinion_or_prediction: '主观观点或预测',
  needs_context: '指代或语境不足',
  mixed_nonfactual: '事实与观点混合',
};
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
const statuses = { running: '核查中', completed: '已回传', failed: '失败', cancelled: '已取消' };
const runs = new Map();
let pinnedRun = '', pinnedStage = '', pinnedKind = '';

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function clock(at) { return new Date(at).toLocaleTimeString('zh-CN', { hour12: false }); }
function selected() { return runs.get(pinnedRun) || [...runs.values()].sort((a, b) => b.started - a.started)[0]; }
let playback, replayTimer;
function stopReplay() { clearTimeout(replayTimer); playback = undefined; }
function frame(run) {
  if (!playback || run?.id !== playback.id) return run;
  const events = run.events.slice(0, playback.index + 1);
  return { ...run, events, ended: null, status: 'running' };
}
function duration(run) { return run ? (((run.ended ?? Date.now()) - run.started) / 1000).toFixed(1) + ' 秒' : '—'; }
function sourceLink(source, label) {
  try {
    const url = new URL(source.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw Error();
    const a = el('a', label); a.href = url.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
  } catch { return el('span', label); }
}

function describe(e) {
  const d = e.data || {};
  if (e.stage === 'input') return ['接收核查原文', (levels[d.level] || d.level) + ' · ' + (d.claim?.length || 0) + ' 个字符' + (d.context ? ' · 含页面语境' : '')];
  if (e.stage === 'return') return [statuses[e.kind] || e.kind, d.message || verdicts[d.verdict] || ''];
  if (e.kind === 'input') {
    if (e.stage === 'triage') return ['调用主张拆解模型', '分析可核查性与原子子主张'];
    if (e.stage === 'search') return ['调用检索规划模型', '规划多角度检索词'];
    return ['调用' + names[e.stage] + '模型', ((d.candidates || d.evidence || []).length) + ' 个来源进入模型'];
  }
  if (e.stage === 'triage') return ['主张拆解完成', (claimTypes[d.claimType] || d.claimType) + ' · ' + (d.subClaims?.length || 0) + ' 条子主张'];
  if (e.stage === 'search') return [d.round === 2 ? '二跳溯源完成' : '检索完成', (d.sources?.length || 0) + ' 个去重候选来源'];
  if (e.stage === 'rank') return ['来源评估完成', (d.eligibleIds?.length || 0) + ' / ' + (d.sources?.length || 0) + ' 个来源进入判定'];
  return ['模型给出结论', verdicts[d.verdict] || d.verdict];
}

function sourceList(container, sources) {
  container.append(el('p', '证据来源（' + sources.length + '）', 'data-label'));
  for (const s of sources) {
    const box = el('details', undefined, 'source');
    const tag = s.usedInJudgment === false ? ' [未进判定]' : '';
    box.append(el('summary', s.id + ' · ' + (s.title || s.rawTitle) + tag));
    const metaParts = [];
    if (s.domain) metaParts.push(s.domain);
    if (s.publishedDate) metaParts.push('日期：' + s.publishedDate);
    if (s.provider) metaParts.push('引擎：' + s.provider);
    if (s.sourceType) metaParts.push(sourceTypes[s.sourceType] || s.sourceType);
    if (s.stance) metaParts.push('立场：' + (stances[s.stance] || s.stance));
    if (s.originCluster) metaParts.push('聚类：' + s.originCluster);
    if (s.fullTextFetched) metaParts.push('已抓取正文');
    if (metaParts.length) box.append(el('p', metaParts.join(' · '), 'meta'));
    if (s.grade) box.append(el('p', '可靠性：' + (grades[s.grade] || s.grade) + '。' + (s.rationale || ''), 'grade'));
    for (const note of s.notes || []) box.append(el('p', note));
    const raw = s.fullText || s.rawExcerpt;
    if (raw) {
      const rawBox = el('details');
      rawBox.append(el('summary', s.fullText ? '查看原始摘录与正文' : '查看原始检索摘录'));
      rawBox.append(el('pre', raw, 'raw-box'));
      box.append(rawBox);
    }
    box.append(sourceLink(s, '查看原始来源'));
    container.append(box);
  }
}

function payload(run, stage) {
  const entries = run?.events.filter(e => e.stage === stage) || [];
  const input = entries.filter(e => e.kind === 'input').at(-1);
  const output = entries.filter(e => e.kind !== 'input').at(-1);
  const kind = pinnedKind || (output ? 'output' : 'input');
  for (const [key, event] of [['input', input], ['output', output]]) {
    const btn = $(key + '-tab');
    btn.setAttribute('aria-pressed', String(kind === key));
    btn.disabled = !event;
  }
  const e = kind === 'input' ? input : output;
  const node = $('payload'); node.replaceChildren();
  if (!e) {
    const text = !run ? '用扩展发起一次核查，即可在这里查看模型收到和返回的数据。' :
      run.ended ? '本次请求没有产生这项数据。' : '等待该阶段数据…';
    node.append(el('p', text, 'empty')); return;
  }
  const d = e.data || {};
  if (d.claim) node.append(el('p', '核查原文', 'data-label'), el('p', d.claim, 'claim'));
  if (d.normalizedClaim) node.append(el('p', '语境消解后说法', 'data-label'), el('p', d.normalizedClaim));
  if (d.level) node.append(el('p', '核查强度：' + (levels[d.level] || d.level), 'meta'));
  if (d.asOfDate || d.date) node.append(el('p', '核查基准日：' + (d.asOfDate || d.date), 'meta'));
  if (d.context) {
    const parts = [];
    if (d.context.pageDomain || d.context.pageUrl) parts.push('来源页：' + (d.context.pageDomain || d.context.pageUrl));
    if (d.context.pageTitle) parts.push('标题：' + d.context.pageTitle);
    if (parts.length) node.append(el('p', parts.join(' · '), 'meta'));
    if (d.context.surroundingText) node.append(el('p', '上下文片段', 'data-label'), el('p', d.context.surroundingText));
  }
  if (d.claimType) {
    node.append(el('p', '可核查性分类：' + (claimTypes[d.claimType] || d.claimType), 'verdict'));
    if (d.contextNote) node.append(el('p', d.contextNote, 'meta'));
  }
  if (d.subClaims?.length) {
    node.append(el('p', '原子子主张', 'data-label'));
    const ul = el('ul');
    for (const c of d.subClaims) ul.append(el('li', `${c.id} [${c.checkable ? '可核查' : '跳过'}]：${c.text}（${c.reason}）`));
    node.append(ul);
  }
  if (d.queries?.length) node.append(el('p', '检索词', 'data-label'), el('p', d.queries.join(' · ')));
  if (d.searchMeta) {
    const sm = d.searchMeta;
    const metaLine = `查询成功：${sm.succeededQueries}/${sm.totalQueries} · 引擎：${(sm.providersUsed || []).join(', ') || '—'} · 全文抓取：${sm.fullTextFetchedCount || 0}`;
    node.append(el('p', metaLine, 'meta'));
    if (sm.excludedOriginUrls?.length) node.append(el('p', '已防自证排除原页：' + sm.excludedOriginUrls.join(', '), 'meta'));
    if (sm.failedQueries?.length) node.append(el('p', '失败查询：' + sm.failedQueries.map(f => `${f.provider}:${f.query}`).join('；'), 'meta'));
  }
  if (d.message) node.append(el('p', d.message));
  if (d.warnings?.length) {
    const ul = el('ul', undefined, 'warn-list');
    for (const w of d.warnings) ul.append(el('li', w));
    node.append(ul);
  }
  if (d.verdict) {
    node.append(el('p', verdicts[d.verdict] || d.verdict, 'verdict'));
    const ranked = run.events.filter(ev => ev.stage === 'rank' && ev.kind === 'output').at(-1)?.data?.sources || d.sources || [];
    if (d.subClaimResults?.length) {
      node.append(el('p', '子主张结论', 'data-label'));
      const ul = el('ul');
      for (const sc of d.subClaimResults) ul.append(el('li', `${sc.id} [${verdicts[sc.verdict] || sc.verdict}]：${sc.explanation}`));
      node.append(ul);
    }
    for (const reason of d.reasons || []) {
      const p = el('p', reason.explanation, 'reason');
      for (const id of reason.sourceIds || []) {
        const source = ranked.find(s => s.id === id);
        if (source) p.append(sourceLink(source, '〔' + id + '〕'));
      }
      node.append(p);
      for (const ref of (reason.evidenceRefs || []).filter(r => r.quote)) {
        node.append(el('blockquote', `「${ref.quote}」 · ${ref.sourceId}（${ref.verified ? '原文已核对' : '未匹配原文'}）`, 'quote-ref'));
      }
    }
    if (d.limitations) node.append(el('p', '局限与边界：' + d.limitations, 'meta'));
  }
  if (d.eligibleIds) node.append(el('p', '进入判定来源：' + (d.eligibleIds.join('、') || '无'), 'meta'));
  const sources = d.sources || d.evidence || d.candidates;
  if (sources) sourceList(node, sources);
}

const buttons = new Map();
for (const [id, name, glyph] of stages) {
  const button = el('button', undefined, 'node');
  const icon = el('span', glyph, 'glyph'); icon.setAttribute('aria-hidden', 'true');
  button.append(icon, el('span', name, 'node-name'), el('span', '待命', 'node-state'));
  button.onclick = () => { pinnedStage = id; pinnedKind = ''; draw(); };
  $('flow').append(button); buttons.set(id, button);
}

function listRuns() {
  const selector = $('requests');
  if (!runs.has(pinnedRun)) { pinnedRun = ''; stopReplay(); }
  selector.replaceChildren(new Option('实时跟随最新请求', ''));
  for (const r of [...runs.values()].sort((a, b) => b.started - a.started)) {
    selector.add(new Option(clock(r.started) + ' · ' + r.claim.slice(0, 24), r.id));
  }
  selector.value = pinnedRun;
}

function draw(pulse = false) {
  const saved = selected(), run = frame(saved), events = run?.events || [], last = events.at(-1);
  $('replay').disabled = !saved?.ended;
  $('replay').textContent = playback ? '结束回放' : '回放链路';
  const stage = pinnedStage || last?.stage || 'input';
  $('run-id').textContent = run ? '#' + run.id.slice(0, 8) : '等待扩展请求';
  $('current-claim').textContent = run?.claim || '';
  $('current-claim').hidden = !run;
  $('run-status').textContent = playback ? '回放中' : statuses[run?.status] || '待命';
  $('model').textContent = run?.model || '—'; $('level').textContent = levels[run?.level] || '—';
  $('duration').textContent = playback ? duration({ ...run, ended: last.at }) : duration(run);
  const rank = events.filter(e => e.stage === 'rank' && e.kind === 'output').at(-1);
  $('count').textContent = rank ? (rank.data.eligibleIds?.length ?? 0) + ' / ' + (rank.data.sources?.length ?? 0) :
    events.some(e => e.stage === 'search' && e.kind === 'output' && !e.data.sources?.length) ? '0 / 0' : '—';
  for (const [id, button] of buttons) {
    const latest = events.filter(e => e.stage === id).at(-1);
    const active = latest?.kind === 'input' && !run?.ended;
    const done = latest && ['output', 'completed'].includes(latest.kind);
    button.classList.toggle('active', active); button.classList.toggle('passed', !!done);
    button.classList.toggle('selected', id === stage); button.setAttribute('aria-pressed', String(id === stage));
    button.lastChild.textContent = done ? '已完成' : active ? '运行中' : latest ? (statuses[latest.kind] || '已中断') :
      run?.ended ? '未执行' : '等待';
    if (pulse && last?.stage === id && id !== 'input') {
      button.classList.remove('pulse'); void button.offsetWidth; button.classList.add('pulse');
    }
  }
  $('inspected').textContent = names[stage]; payload(run, stage);
  $('event-count').textContent = events.length + ' 条';
  const rows = [...events].reverse().map(e => {
    const li = el('li', undefined, 'event'), text = el('div');
    const [title, detail] = describe(e);
    text.append(el('strong', title), el('small', detail)); li.append(el('time', clock(e.at)), text); return li;
  });
  $('timeline').replaceChildren(...(rows.length ? rows : [el('li', '等待第一条核查事件。', 'empty')]));
}

$('replay').onclick = () => {
  if (playback) { stopReplay(); draw(); return; }
  const run = selected();
  if (!run?.ended) return;
  pinnedRun = run.id; $('requests').value = run.id; pinnedStage = pinnedKind = '';
  playback = { id: run.id, index: 0 };
  function advance() {
    if (!playback || !runs.has(run.id)) { stopReplay(); draw(); return; }
    draw(true);
    replayTimer = setTimeout(() => {
      if (++playback.index >= run.events.length - 1) { stopReplay(); draw(true); }
      else advance();
    }, 950);
  }
  advance();
};
$('requests').onchange = e => { stopReplay(); pinnedRun = e.target.value; pinnedStage = pinnedKind = ''; draw(); };
for (const kind of ['input', 'output']) $(kind + '-tab').onclick = () => { pinnedKind = kind; draw(); };
const stream = new EventSource('/monitor/events');
stream.onopen = () => { $('connection').textContent = '实时连接'; $('connection').classList.add('live'); };
stream.onerror = () => { $('connection').textContent = '正在重连'; $('connection').classList.remove('live'); };
stream.addEventListener('snapshot', e => {
  runs.clear(); for (const r of JSON.parse(e.data)) runs.set(r.id, r); listRuns(); draw();
});
stream.addEventListener('update', e => {
  const { run, removed } = JSON.parse(e.data);
  const previous = selected()?.id;
  runs.set(run.id, run); for (const id of removed) runs.delete(id);
  listRuns();
  if (previous !== selected()?.id) pinnedStage = pinnedKind = '';
  if (run.id === selected()?.id || previous !== selected()?.id) draw(true);
});
setInterval(() => { const r = selected(); if (!playback && r && !r.ended) $('duration').textContent = duration(r); }, 200);
draw();
