const $ = id => document.getElementById(id);
const stages = [
  ['input', '原文接入', '⌁'], ['search', '联网检索', '◎'], ['rank', '来源排序', '≋'],
  ['judge', '证据判定', '◇'], ['return', '结果回传', '↗'],
];
const names = Object.fromEntries(stages.map(([id, name]) => [id, name]));
const levels = { light: '轻度', mild: '中度', heavy: '深度' };
const verdicts = { supported: '证据支持', contradicted: '与证据不符', mixed: '证据不一致', insufficient_evidence: '证据不足' };
const grades = { high: '高', moderate: '中', low: '低' };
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
  if (e.stage === 'input') return ['接收核查原文', levels[d.level] + ' · ' + d.claim.length + ' 个字符'];
  if (e.stage === 'return') return [statuses[e.kind], d.message || verdicts[d.verdict]];
  if (e.kind === 'input') {
    return ['调用' + names[e.stage] + '模型', e.stage === 'search' ? '提交原文，启用联网检索' :
      (d.candidates || d.evidence).length + ' 个来源进入模型'];
  }
  if (e.stage === 'search') return ['检索完成', d.sources.length + ' 个带引用的来源'];
  if (e.stage === 'rank') return ['来源评估完成', d.eligibleIds.length + ' / ' + d.sources.length + ' 个来源可用于判定'];
  return ['模型给出结论', verdicts[d.verdict]];
}
function sourceList(container, sources) {
  container.append(el('p', '证据来源（' + sources.length + '）', 'data-label'));
  for (const s of sources) {
    const box = el('details', undefined, 'source');
    box.append(el('summary', s.id + ' · ' + s.title));
    if (s.grade) box.append(el('p', '可靠性：' + grades[s.grade] + '。' + s.rationale, 'grade'));
    for (const note of s.notes || []) box.append(el('p', note));
    box.append(sourceLink(s, '查看原始来源'));
    container.append(box);
  }
}
function payload(run, stage) {
  const entries = run?.events.filter(e => e.stage === stage) || [];
  const input = entries.find(e => e.kind === 'input'), output = entries.find(e => e.kind !== 'input');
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
  if (d.level) node.append(el('p', '核查强度：' + levels[d.level], 'meta'));
  if (d.date) node.append(el('p', '检索日期：' + d.date, 'meta'));
  if (d.queries?.length) node.append(el('p', '检索词', 'data-label'), el('p', d.queries.join(' · ')));
  if (d.message) node.append(el('p', d.message));
  if (d.verdict) {
    node.append(el('p', verdicts[d.verdict], 'verdict'));
    const ranked = run.events.find(e => e.stage === 'rank' && e.kind === 'output')?.data.sources || [];
    for (const reason of d.reasons || []) {
      const p = el('p', reason.explanation, 'reason');
      for (const id of reason.sourceIds) {
        const source = ranked.find(s => s.id === id);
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
  const rank = events.find(e => e.stage === 'rank' && e.kind === 'output');
  $('count').textContent = rank ? rank.data.eligibleIds.length + ' / ' + rank.data.sources.length :
    events.some(e => e.stage === 'search' && e.kind === 'output' && !e.data.sources.length) ? '0 / 0' : '—';
  for (const [id, button] of buttons) {
    const latest = events.filter(e => e.stage === id).at(-1);
    const active = latest?.kind === 'input' && !run?.ended;
    const done = latest && ['output','completed'].includes(latest.kind);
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
