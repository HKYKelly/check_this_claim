import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaim, levels } from './pipeline.mjs';
import { OutputLimitError } from './nvidia.mjs';

const claim = '它于五月通车。';
const context = { before: '这里介绍青河大桥。', title: '工程档案' };
const statement = '青河大桥于五月通车。';
const hit = (id, note) => ({ url: 'https://example.com/' + id, title: '档案 ' + id, notes: [note] });

function fixture(level = 'mild') {
  const questions = Array.from({ length: levels[level].questions }, (_, i) => '青河大桥的通车记录之' + i + '是什么？');
  const calls = [];
  return {
    questions, calls,
    async search(queries, settings) {
      assert.deepEqual(queries, questions);
      assert.equal(settings, levels[level]);
      return queries.map((query, i) => ({ query, hits: [hit(i, '前言。五月已通车。')] }));
    },
    async complete(req) {
      calls.push(req);
      switch (req.name) {
        case 'plan_questions': return { statement, questions };
        case 'validate_relevance': return Object.fromEntries(req.data.documents.map(d => [d.id, { passage: 2, summary: '档案记录五月通车。' }]));
        case 'judge_claim': return { verdict: 'supported', reasons: [{ explanation: '档案记录五月通车。', sourceIds: [req.data.evidence[0].id] }] };
        default: assert.fail('unexpected call ' + req.name);
      }
    },
  };
}

for (const [level, settings] of Object.entries(levels)) {
  test(level + ' runs one planner, one validator per populated question, and one grounded judge', async () => {
    const f = fixture(level), trace = [], progress = [];
    const result = await checkClaim(claim, f, { context, level, onProgress: e => progress.push(e.stage),
      onTrace: (stage, kind, data) => trace.push({ stage, kind, data }) });
    assert.deepEqual(progress, ['rephrase','search','gather','validate','filter','judge']);
    assert.deepEqual(trace.map(e => [e.stage,e.kind]), progress.flatMap(s => [[s,'input'],[s,'output']]));
    assert.equal(f.calls.length, 2 + settings.questions);
    assert.equal(result.verdict, 'supported');
    assert.deepEqual(result.reasons[0].sourceIds, ['S1']);
    for (const call of f.calls) {
      assert.equal(call.data.claim, claim);
      assert.deepEqual(call.data.context, context);
    }
    const judge = f.calls.at(-1);
    assert.equal(judge.effort, settings.effort);
    assert.equal(judge.data.statement, statement);
    assert.deepEqual(judge.data.evidence[0].passages, [{ question: f.questions[0], quote: '五月已通车。', url: 'https://example.com/0' }]);
    assert.ok(judge.data.evidence.every(d => !('notes' in d)));
    assert.deepEqual(result.questions, f.questions);
  });
}

test('eight validators overlap and judgment waits for the last branch', { timeout: 3000 }, async () => {
  const f = fixture('heavy'), releases = [];
  const run = checkClaim(claim, { ...f, complete: async req => {
    if (req.name === 'validate_relevance') await new Promise(resolve => releases.push(resolve));
    return f.complete(req);
  } }, { level: 'heavy' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases.length, 8);
  releases.slice(1).reverse().forEach(resolve => resolve());
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!f.calls.some(c => c.name === 'judge_claim'));
  releases[0]();
  const result = await run;
  assert.deepEqual(result.sources.map(s => s.id), f.questions.map((_, i) => 'S' + (i + 1)));
});

test('shared URL preserves question-specific passages and evidence budget covers different questions', async () => {
  const f = fixture('light');
  const result = await checkClaim(claim, { ...f, search: async queries => queries.map((query, i) => ({
    query, hits: i === 0 ? [hit('shared','序。记录甲。'),hit('extra','序。其他材料。')] :
      [hit(i,'序。记录之' + i + '。'),hit('shared','序。引文之' + i + '。')],
  })) }, { level: 'light' });
  const judge = f.calls.at(-1);
  assert.deepEqual(judge.data.evidence.map(d => d.id), ['S1','S3','S4']);
  assert.deepEqual(judge.data.evidence[0].passages.map(p => p.quote), ['记录甲。','引文之1。','引文之2。']);
  assert.equal(result.sources[1].selection, 'limit');
});

test('no hits or no relevant passages ends without a judge', async () => {
  for (const emptyHits of [true, false]) {
    const f = fixture();
    const result = await checkClaim(claim, { search: emptyHits ? async qs => qs.map(query => ({ query,hits:[] })) : f.search,
      complete: req => req.name === 'validate_relevance' ? Object.fromEntries(req.data.documents.map(d => [d.id, { passage: 0, summary: '' }])) : f.complete(req) });
    assert.equal(result.verdict, 'insufficient_evidence');
    assert.ok(result.sources.every(s => s.selection === 'irrelevant'));
    assert.ok(!f.calls.some(c => c.name === 'judge_claim'));
    assert.deepEqual(result.reasons[0].sourceIds, []);
  }
});

test('planner and judge reject malformed responses, wrong counts, duplicate questions, and unvalidated citations', async () => {
  const f = fixture();
  for (const badPlan of [{ statement, questions: [] }, { statement: ' ', questions: f.questions },
    { statement, questions: f.questions.map(() => f.questions[0]) }]) {
    let attempts = 0;
    await assert.rejects(checkClaim(claim, { ...f, complete: () => { attempts++; return badPlan; },
      search: () => assert.fail('invalid plan searched') }), /模型未返回/);
    assert.equal(attempts, 2);
  }
  let tries = 0;
  const result = await checkClaim(claim, { ...f, complete: req => {
    if (req.name === 'judge_claim' && !tries++) return { verdict: 'supported', reasons: [{ explanation: '理由', sourceIds: ['S888'] }] };
    return f.complete(req);
  } });
  assert.equal(tries, 2);
  assert.equal(result.verdict, 'supported');
});

test('partial errors and invalid passage numbers stay out of evidence', async () => {
  const f = fixture();
  const result = await checkClaim(claim, { ...f, search: async (queries, settings) =>
    (await f.search(queries, settings)).map((b, i) => i === 4 ? { ...b, hits: [], failed: true } : b),
    complete: async req => {
      if (req.name === 'validate_relevance') {
        if (req.data.question === f.questions[0]) throw new OutputLimitError();
        if (req.data.question === f.questions[1]) return { S2: { passage: 999, summary: '虚构' } };
        if (req.data.question === f.questions[2]) return { S1: { passage: 1, summary: '串题' } };
      }
      return f.complete(req);
    } });
  assert.deepEqual(result.validationFailures, f.questions.slice(0,3));
  assert.equal(result.searches.at(-1).failed, true);
  assert.deepEqual(f.calls.at(-1).data.evidence.map(d => d.id), ['S4']);
  assert.deepEqual(result.sources.map(s => s.selection), ['unavailable','unavailable','unavailable','eligible']);
});

test('provider failure, complete validation failure and cancellation never become a factual verdict', async () => {
  const f = fixture();
  await assert.rejects(checkClaim(claim, { ...f, search: async () => { throw Error('search unavailable'); } }), /search unavailable/);
  await assert.rejects(checkClaim(claim, { ...f, complete: req => req.name === 'validate_relevance' ? {} : f.complete(req) }), /全部相关性验证/);
  const controller = new AbortController();
  await assert.rejects(checkClaim(claim, { ...f, complete: req => {
    if (req.name === 'validate_relevance') controller.abort();
    return f.complete(req);
  } }, { signal: controller.signal }), { name: 'AbortError' });
  assert.ok(!f.calls.some(c => c.name === 'judge_claim'));
});

test('validators can only select existing passages and a verdict about proportions requires quantities in cited text', async () => {
  const f = fixture();
  const result = await checkClaim('九成居民选择这座桥。', { ...f, complete: req => {
    if (req.name === 'validate_relevance') {
      const doc = req.data.documents[0];
      assert.deepEqual(req.schema.required, [doc.id]);
      assert.deepEqual(req.schema.properties[doc.id].properties.passage.enum, [0, 1, 2]);
    }
    return f.complete(req);
  } });
  assert.equal(result.verdict, 'insufficient_evidence');
  assert.deepEqual(result.reasons[0].sourceIds, ['S1']);
});
