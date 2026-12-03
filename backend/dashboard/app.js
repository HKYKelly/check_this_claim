const $ = id => document.getElementById(id);
const stages = [
  ['input', '原文接入', '⌁'], ['rephrase', '补全与拟题', '✧'], ['search', '并行检索', '◎'],
  ['gather', '合并重复项', '⊙'], ['validate', '验证相关性', '≋'], ['filter', '选取证据', '▽'],
  ['judge', '证据判定', '◇'], ['return', '结果回传', '↗'],
];
const names = Object.fromEntries(stages.map(([id, name]) => [id, name]));
const levels = { light: '轻度', mild: '中度', heavy: '深度' };
const verdicts = { supported: '证据支持', contradicted: '与证据不符', mixed: '部分支持或证据有分歧', insufficient_evidence: '证据不足' };
const selection = { eligible: '已入选', irrelevant: '未找到相关摘录', limit: '超过本档判读条数', unavailable: '验证未完成' };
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
function selected() { return runs.get(pinnedRun) || [...runs.values()].sort((a,b) => b.started - a.started)[0]; }
let playback, replayTimer;
function stopReplay() { clearTimeout(replayTimer); playback = undefined; }
function frame(run) {
  if (!playback || run?.id !== playback.id) return run;
  const events = run.events.slice(0, playback.index + 1);
  return { ...run, events, ended: null, status: 'running' };
}
function duration(run) { return run ? (( (run.ended ?? Date.now()) - run.started) / 1000).toFixed(1) + ' 秒' : '—'; }
function sourceLink(source, label) {
  try {
    const url = new URL(source.url);
    if (!['http:', 'https:'].includes(url.protocol)) throw Error();
    const a = el('a', label); a.href = url.href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a;
  } catch { return el('span', label); }
}
function describe(e) {
  const d = e.data;
  if (e.kind === 'log') return [names[e.stage] + ' · ' + ({ error:'错误', warn:'提醒' }[d.severity] || '运行日志'),
    d.message + (d.elapsedMs ? '（' + (d.elapsedMs / 1000).toFixed(1) + ' 秒）' : '')];
  if (e.stage === 'input') return ['接收核查原文', levels[d.level] + ' · ' + d.claim.length + ' 个字符'];
  if (e.stage === 'return') return [statuses[e.kind], d.message || verdicts[d.verdict]];
  if (e.kind === 'input') return [names[e.stage], '开始处理'];
  switch (e.stage) {
    case 'rephrase': return ['拟题完成', d.questions.length + ' 个检索问题'];
    case 'search': return ['检索完成', d.hitCount + ' 条命中'];
    case 'gather': return ['去重完成', d.hitCount + ' 条命中合并为 ' + d.sources.length + ' 个来源'];
    case 'validate': return ['验证完成', d.sources.filter(s => s.passages.length).length + '／' + d.sources.length + ' 个来源含有相关摘录'];
    case 'filter': return ['筛选完成', d.eligibleIds.length + ' / ' + d.sources.length + ' 个来源进入判定'];
    default: return ['形成结论', verdicts[d.verdict]];
  }
}
function sourceList(container, sources) {
  container.append(el('p', '证据来源（' + sources.length + '）', 'data-label'));
  for (const s of sources) {
    const box = el('details', undefined, 'source');
    box.append(el('summary', s.id + ' · ' + s.title));
    if (s.queries) box.append(el('p', '检索问题 · ' + s.queries.join(' ／ ')));
    if (s.selection) box.append(el('p', selection[s.selection], 'grade'));
    for (const passage of s.passages || []) {
      box.append(el('p', passage.question));
      if (passage.summary) box.append(el('p', passage.summary));
      box.append(el('blockquote', passage.quote));
      if (passage.url !== s.url) box.append(sourceLink(passage, '打开引文出处'));
    }
    for (const mirror of (s.urls || []).slice(1)) box.append(sourceLink({ url: mirror }, '同条记录的其他网址'), ' ');
    for (const note of s.notes || []) box.append(el('p', note));
    box.append(sourceLink(s, '查看原始来源'));
    container.append(box);
  }
}
function payload(run, stage) {
  const entries = run?.events.filter(e => e.stage === stage) || [];
  const input = entries.find(e => e.kind === 'input'), output = entries.find(e => e.kind !== 'input' && e.kind !== 'log');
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
  const d = e.data;
  if (d.claim) node.append(el('p', '核查原文', 'data-label'), el('p', d.claim, 'claim'));
  if (d.context) {
    for (const [field, label] of [['title', '网页标题'], ['before', '选区前文'], ['after', '选区后文']]) {
      if (d.context[field]) node.append(el('p', label, 'data-label'), el('p', d.context[field]));
    }
  }
  if (d.level) node.append(el('p', '核查强度：' + levels[d.level], 'meta'));
  if (d.date) node.append(el('p', '检索日期：' + d.date, 'meta'));
  if (d.statement) node.append(el('p', '补全后的说法', 'data-label'), el('p', d.statement, 'claim'));
  if (d.questions) {
    node.append(el('p', '检索问题', 'data-label'));
    for (const q of d.questions) node.append(el('p', q));
  }
  for (const q of d.validationFailures || []) node.append(el('p', '验证未完成 · ' + q));
  for (const q of d.searches || []) node.append(el('p', q.query + ' · ' + (q.failed ? '检索失败' : q.hits + ' 条命中')));
  for (const match of d.matches || []) {
    const list = el('details', undefined, 'source');
    list.append(el('summary', match.query + ' · 原始命中 ' + match.records.length + ' 条'));
    for (const hit of match.records) {
      const p = el('p'); p.append(sourceLink(hit, hit.title)); list.append(p);
    }
    node.append(list);
  }
  if (d.hitCount != null) node.append(el('p', '原始命中 ' + d.hitCount + ' 条', 'meta'));
  if (d.limit) node.append(el('p', '本档最多判读 ' + d.limit + ' 个来源'));
  if (d.message) node.append(el('p', d.message));
  if (d.verdict) {
    node.append(el('p', verdicts[d.verdict], 'verdict'));
    for (const reason of d.reasons || []) {
      const p = el('p', reason.explanation, 'reason');
      for (const id of reason.sourceIds) {
        const source = d.sources?.find(s => s.id === id);
        if (source) p.append(sourceLink(source, '〔' + id + '〕'));
      }
      node.append(p);
    }
  }
  if (d.eligibleIds) node.append(el('p', '保留来源：' + (d.eligibleIds.join('、') || '无'), 'meta'));
  const sources = d.sources || d.evidence || d.candidates;
  if (sources) sourceList(node, sources);
}
const buttons = new Map();
for (const [id, name, glyph] of stages) {
  const button = el('button', undefined, 'node');
  const icon = el('span', glyph, 'glyph'); icon.setAttribute('aria-hidden','true');
  button.append(icon, el('span', name, 'node-name'), el('span', '待命', 'node-state'));
  button.onclick = () => { pinnedStage = id; pinnedKind = ''; draw(); };
  $('flow').append(button); buttons.set(id, button);
}
function listRuns() {
  const selector = $('requests');
  if (!runs.has(pinnedRun)) { pinnedRun = ''; stopReplay(); }
  selector.replaceChildren(new Option('实时跟随最新请求', ''));
  for (const r of [...runs.values()].sort((a,b) => b.started - a.started)) {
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
  const filter = events.find(e => e.stage === 'filter' && e.kind === 'output');
  $('count').textContent = filter ? filter.data.eligibleIds.length + ' / ' + filter.data.sources.length :
    events.some(e => e.stage === 'search' && e.kind === 'output' && e.data.hitCount === 0) ? '0 / 0' : '—';
  for (const [id, button] of buttons) {
    const latest = events.filter(e => e.stage === id).at(-1);
    const active = ['input', 'log'].includes(latest?.kind) && !run?.ended;
    const done = latest && ['output','completed'].includes(latest.kind);
    button.classList.toggle('active', active); button.classList.toggle('passed', !!done);
    button.classList.toggle('selected', id === stage); button.setAttribute('aria-pressed', String(id === stage));
    button.lastChild.textContent = done ? '已完成' : active ? '运行中' : latest ? (statuses[latest.kind] || (run?.status === 'cancelled' ? '连接已断开' : '已中断')) :
      run?.ended ? '未执行' : '等待';
    if (pulse && last?.stage === id && id !== 'input') {
      button.classList.remove('pulse'); void button.offsetWidth; button.classList.add('pulse');
    }
  }
  $('inspected').textContent = names[stage]; payload(run, stage);
  $('event-count').textContent = events.length + ' 条';
  const rows = [...events].reverse().map(e => {
    const li = el('li', undefined, 'event'), text = el('div');
    li.dataset.severity = e.data.severity || e.kind;
    const [title, detail] = describe(e);
    text.append(el('strong', title), el('small', detail)); li.append(el('time', clock(e.at)), text); return li;
  });
  $('timeline').replaceChildren(...(rows.length ? rows : [el('li','等待第一条核查事件。','empty')]));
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
for (const kind of ['input','output']) $(kind + '-tab').onclick = () => { pinnedKind = kind; draw(); };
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
