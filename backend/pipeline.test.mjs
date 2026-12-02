import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaim } from './pipeline.mjs';

const candidates = [
  { id: 'S1', url: 'https://example.org/archive', title: 'Archive', notes: ['Mission record: 1969.'] },
  { id: 'S2', url: 'https://example.net/post', title: 'Post', notes: ['A post says 1971.'] },
];
const ratings = { ratings: [
  { id: 'S2', grade: 'low', rationale: '没有可验证的出处。', title: '网络帖子', note: '帖子声称登陆发生于一九七一年。' },
  { id: 'S1', grade: 'high', rationale: '有明确日期的任务档案。', title: '任务档案', note: '任务档案记载登陆发生于一九六九年。' },
] };
const verdict = { verdict: 'supported', reasons: [{ explanation: '任务档案证实了登陆年份。', sourceIds: ['S1'] }] };
function fixture({ hits = candidates, ranking = ratings, decision = verdict } = {}) {
  const calls = [], searches = [];
  return { calls, searches,
    complete: async request => {
      calls.push(request);
      return { plan_search: { queries: ['任务档案', '独立报道'] }, rank_sources: ranking, judge_claim: decision }[request.name];
    },
    search: async (queries, settings) => { searches.push({ queries, settings }); return hits; },
  };
}

test('retrieved links and eligible evidence pass through ranking, tracing and judgment', async () => {
  const trace = [], stages = [], services = fixture();
  const result = await checkClaim('登陆年份。', services, {
    onProgress: e => stages.push(e), onTrace: (stage, kind, data) => trace.push({ stage, kind, data }),
  });
  assert.deepEqual(trace.map(e => [e.stage, e.kind]), [
    ['search','input'], ['search','output'], ['rank','input'], ['rank','output'], ['judge','input'], ['judge','output'],
  ]);
  assert.deepEqual(stages, [{ stage: 'search' }, { stage: 'rank', count: 2 }, { stage: 'judge', count: 1 }]);
  assert.deepEqual(trace[1].data.queries, services.searches[0].queries);
  assert.deepEqual(trace[2].data.candidates, trace[1].data.sources);
  assert.deepEqual(trace[4].data.evidence.map(s => s.id), ['S1']);
  assert.deepEqual(result.sources.map(s => s.grade), ['high', 'low']);
  assert.equal(result.sources[0].url, candidates[0].url);
  assert.equal(result.verdict, trace[5].data.verdict);
});

test('empty retrieval and exclusively low-rated sources abstain without a judge call', async () => {
  for (const services of [fixture({ hits: [] }), fixture({ ranking: {
    ratings: ratings.ratings.map(r => ({ ...r, grade: 'low' })),
  } })]) {
    const result = await checkClaim('说法', services);
    assert.equal(result.verdict, 'insufficient_evidence');
    assert.ok(!services.calls.some(r => r.name === 'judge_claim'));
  }
});
test('failed search, incomplete ranking and fabricated IDs cannot produce a verdict', async () => {
  for (const services of [
    { ...fixture(), search: async () => { throw Error('检索失败'); } },
    fixture({ ranking: { ratings: [ratings.ratings[0]] } }),
    fixture({ decision: { ...verdict, reasons: [{ explanation: '虚构来源。', sourceIds: ['S3'] }] } }),
  ]) await assert.rejects(checkClaim('说法', services));
});
test('each level applies the appropriate NVIDIA reasoning mode and search limits', async () => {
  for (const [level, effort, chars, calls] of [
    ['light','none',1600,2], ['mild','low',3200,5], ['heavy','high',4800,9],
  ]) {
    const services = fixture();
    await checkClaim('说法', services, { level });
    assert.deepEqual(services.calls.map(r => r.effort), [effort, effort, effort]);
    assert.equal(services.searches[0].settings.chars, chars);
    assert.equal(services.searches[0].settings.calls, calls);
  }
});
