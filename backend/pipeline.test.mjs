import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaim, quoteMatchesSource } from './pipeline.mjs';

const rawCandidates = [
  {
    id: 'S1',
    url: 'https://nasa.gov/mission/apollo-11',
    domain: 'nasa.gov',
    title: 'NASA Apollo 11 Mission Log',
    rawTitle: 'NASA Apollo 11 Mission Log',
    publishedDate: '1999-07-20',
    author: 'NASA History Office',
    rawExcerpt: 'Apollo 11 landed on the Moon on July 20, 1969, using the LM-5 Eagle.',
    notes: ['Apollo 11 landed on the Moon on July 20, 1969, using the LM-5 Eagle.'],
    matchedQueries: ['NASA Apollo 11 mission log'],
  },
  {
    id: 'S2',
    url: 'https://forum.example.net/post',
    domain: 'forum.example.net',
    title: 'Forum Post',
    rawTitle: 'Forum Post',
    publishedDate: null,
    author: null,
    rawExcerpt: 'Some random post claims 1971.',
    notes: ['Some random post claims 1971.'],
    matchedQueries: ['Apollo 11 year'],
  },
];

const round2Candidates = [
  {
    id: 'S3',
    url: 'https://smithsonian.example.org/apollo-11-record',
    domain: 'smithsonian.example.org',
    title: 'Smithsonian Air & Space Record',
    rawTitle: 'Smithsonian Air & Space Record',
    publishedDate: '2019-07-16',
    author: 'Curatorial Staff',
    rawExcerpt: 'Independent archival record confirms July 20, 1969 lunar landing.',
    notes: ['Independent archival record confirms July 20, 1969 lunar landing.'],
    matchedQueries: ['Smithsonian Apollo 11 lunar landing date'],
  },
];

const triageOk = {
  claimType: 'factual',
  normalizedClaim: 'NASA 的 Apollo 11 于 1969 年登月。',
  contextNote: '已结合上下文明确指代对象为 Apollo 11 任务。',
  subClaims: [
    { id: 'C1', text: 'Apollo 11 于 1969 年实现登月。', checkable: true, reason: '有明确事件与年份，可核查。' },
  ],
};

const ratingsRound1 = {
  ratings: [
    {
      id: 'S2', grade: 'low', sourceType: 'derivative_or_social', stance: 'refutes',
      originCluster: 'forum-post-1', needsFullText: false,
      rationale: '匿名论坛帖子缺少出处。', title: '匿名论坛帖子', note: '匿名帖子声称年份为 1971 年。',
    },
    {
      id: 'S1', grade: 'high', sourceType: 'primary_record', stance: 'supports',
      originCluster: 'nasa-apollo-11', needsFullText: true,
      rationale: 'NASA 官方任务档案，属于一手权威记录。', title: 'NASA Apollo 11 任务日志',
      note: '日志记载 Apollo 11 登月日期。',
    },
  ],
  followUpQueries: ['Smithsonian Apollo 11 lunar landing date'],
};

const ratingsRound2 = {
  ratings: [
    {
      id: 'S3', grade: 'high', sourceType: 'independent_reporting', stance: 'supports',
      originCluster: 'smithsonian-archive', needsFullText: false,
      rationale: '独立机构档案复核。', title: '史密森尼航空航天档案',
      note: '独立档案确认 1969 年 7 月 20 日登月。',
    },
  ],
  followUpQueries: [],
};

const verdictOk = {
  verdict: 'supported',
  subClaimResults: [
    { id: 'C1', claim: 'Apollo 11 于 1969 年实现登月。', verdict: 'supported', explanation: 'NASA 一手档案与独立机构档案均确认日期为 1969 年 7 月 20 日。', sourceIds: ['S1', 'S3'] },
  ],
  reasons: [
    {
      explanation: 'NASA 官方档案明确记载 Apollo 11 登月日期为 1969 年 7 月 20 日。',
      evidenceRefs: [{ sourceId: 'S1', quote: 'Apollo 11 landed on the Moon on July 20, 1969' }],
    },
  ],
  limitations: '仅针对 Apollo 11 首次登月日期进行核查。',
};

function fixture({
  triage = triageOk,
  queries = ['NASA Apollo 11 mission log', 'Apollo 11 controversy'],
  hitsRound1 = rawCandidates,
  hitsRound2 = round2Candidates,
  ranking1 = ratingsRound1,
  ranking2 = ratingsRound2,
  decision = verdictOk,
  fetchContent,
} = {}) {
  const calls = [];
  const searches = [];
  let rankCount = 0;
  return {
    calls,
    searches,
    complete: async request => {
      calls.push(request);
      if (request.name === 'triage_claim') return triage;
      if (request.name === 'plan_search') return { queries };
      if (request.name === 'rank_sources') {
        rankCount += 1;
        return rankCount === 1 ? ranking1 : ranking2;
      }
      if (request.name === 'judge_claim') return decision;
      throw new Error('Unexpected call: ' + request.name);
    },
    search: async (qs, settings) => {
      searches.push({ queries: qs, settings });
      if (searches.length === 1) return hitsRound1;
      return hitsRound2;
    },
    fetchContent,
  };
}

test('full pipeline preserves raw excerpts, supports English acronyms, runs 2nd-hop & full-text fetch, and verifies quotes', async () => {
  const trace = [];
  const stages = [];
  const services = fixture({
    fetchContent: async urls => new Map(urls.map(u => [u, {
      text: 'Full archive confirmation: Apollo 11 landed on the Moon on July 20, 1969, using the LM-5 Eagle. Crew returned safely.',
      publishedDate: '1999-07-20',
      author: 'NASA',
    }])),
  });

  const result = await checkClaim('Apollo 11 于 1969 年登月。', services, {
    level: 'mild',
    context: {
      pageUrl: 'https://blog.example.com/article?token=secret#frag',
      pageTitle: '太空历史回顾',
      surroundingText: '本文讨论阿波罗计划。Apollo 11 于 1969 年登月。',
    },
    onProgress: e => stages.push(e),
    onTrace: (stage, kind, data) => trace.push({ stage, kind, data }),
  });

  assert.equal(result.verdict, 'supported');
  assert.equal(stages[0].stage, 'triage');
  assert.ok(stages.some(s => s.stage === 'search' && s.round === 1));
  assert.ok(stages.some(s => s.stage === 'search' && s.round === 2));
  assert.ok(stages.some(s => s.stage === 'judge'));

  // Raw excerpts & fullText must reach judge_claim intact (not overwritten by ranker's Chinese summary)
  const judgeCall = services.calls.find(c => c.name === 'judge_claim');
  assert.ok(judgeCall.data.asOfDate);
  assert.equal(judgeCall.data.evidence[0].rawExcerpt, rawCandidates[0].rawExcerpt);
  assert.ok(judgeCall.data.evidence[0].fullText.includes('Full archive confirmation'));

  // Private query-string pageUrl must NOT leak to LLM calls, while search receives excludeUrl
  const triageCall = services.calls.find(c => c.name === 'triage_claim');
  assert.equal(triageCall.data.context.pageDomain, 'blog.example.com');
  assert.equal(triageCall.data.context.pageUrl, undefined);
  assert.equal(services.searches[0].settings.excludeUrl, 'https://blog.example.com/article?token=secret');

  // Quote verification succeeded
  assert.equal(result.reasons[0].evidenceRefs[0].verified, true);
  assert.equal(result.sources.find(s => s.id === 'S1').fullTextFetched, true);
});

test('triage abstains on opinions/predictions and unresolved context without searching', async () => {
  const opinionServices = fixture({
    triage: {
      claimType: 'opinion_or_prediction',
      normalizedClaim: '这部电影是史上最好的科幻片。',
      contextNote: '属于主观审美评价。',
      subClaims: [{ id: 'C1', text: '这部电影是史上最好的科幻片。', checkable: false, reason: '主观价值判断。' }],
    },
  });
  const opRes = await checkClaim('这部电影是史上最好的科幻片。', opinionServices);
  assert.equal(opRes.verdict, 'non_factual');
  assert.equal(opinionServices.searches.length, 0);

  const ctxServices = fixture({
    triage: {
      claimType: 'needs_context',
      normalizedClaim: '他去年已经辞职。',
      contextNote: '未指明“他”是谁，也无上下文。',
      subClaims: [{ id: 'C1', text: '某人去年辞职。', checkable: false, reason: '缺少主语。' }],
    },
  });
  const ctxRes = await checkClaim('他去年已经辞职。', ctxServices);
  assert.equal(ctxRes.verdict, 'insufficient_evidence');
  assert.equal(ctxServices.searches.length, 0);
});

test('empty retrieval, self-citation-only retrieval, and low-only sources abstain without judge call', async () => {
  const emptyServices = fixture({ hitsRound1: [] });
  const r1 = await checkClaim('说法', emptyServices);
  assert.equal(r1.verdict, 'insufficient_evidence');
  assert.ok(!emptyServices.calls.some(c => c.name === 'judge_claim'));

  const selfOnlyServices = fixture({
    hitsRound1: { sources: [], totalQueries: 2, succeededQueries: 2, failedQueries: [], excludedOriginUrls: ['https://blog.example.com/post'], providersUsed: ['exa'] },
  });
  const r2 = await checkClaim('说法', selfOnlyServices);
  assert.equal(r2.verdict, 'insufficient_evidence');
  assert.ok(r2.warnings.some(w => w.includes('当前网页')));

  const lowOnlyServices = fixture({
    ranking1: {
      ratings: rawCandidates.map(s => ({
        id: s.id, grade: 'low', sourceType: 'derivative_or_social', stance: 'irrelevant',
        originCluster: 'c-' + s.id, needsFullText: false, rationale: '无关。', title: '无关条目', note: '内容无关。',
      })),
      followUpQueries: [],
    },
  });
  const r3 = await checkClaim('说法', lowOnlyServices);
  assert.equal(r3.verdict, 'insufficient_evidence');
  assert.ok(!lowOnlyServices.calls.some(c => c.name === 'judge_claim'));
});

test('hard sufficiency gate downgrades single moderate or single-cluster syndicated reprints', async () => {
  const singleModServices = fixture({
    hitsRound1: [
      { id: 'S1', url: 'https://news1.example/a', domain: 'news1.example', title: 'Report A', rawExcerpt: 'Report A says X happened in 2024.' },
      { id: 'S2', url: 'https://news2.example/b', domain: 'news2.example', title: 'Report B', rawExcerpt: 'Syndicated copy of Report A says X happened in 2024.' },
    ],
    ranking1: {
      ratings: [
        { id: 'S1', grade: 'moderate', sourceType: 'independent_reporting', stance: 'supports', originCluster: 'same-wire', needsFullText: false, rationale: '二手报道。', title: '报道甲', note: '报道甲转述发生于 2024 年。' },
        { id: 'S2', grade: 'moderate', sourceType: 'derivative_or_social', stance: 'supports', originCluster: 'same-wire', needsFullText: false, rationale: '同源转载。', title: '报道乙', note: '同源转载甲的内容。' },
      ],
      followUpQueries: [],
    },
    decision: {
      verdict: 'supported',
      subClaimResults: [{ id: 'C1', claim: '事件发生于 2024 年。', verdict: 'supported', explanation: '报道称发生于 2024 年。', sourceIds: ['S1', 'S2'] }],
      reasons: [{ explanation: '媒体报道如此记载。', evidenceRefs: [{ sourceId: 'S1', quote: 'Report A says X happened in 2024.' }] }],
      limitations: '仅有同源媒体转述。',
    },
  });

  const res = await checkClaim('X 发生于 2024 年。', singleModServices);
  assert.equal(res.verdict, 'insufficient_evidence');
  assert.equal(res.modelVerdict, 'supported');
  assert.ok(res.warnings.some(w => w.includes('定性证据门槛')));
});

test('fabricated quote downgrades definitive verdict to insufficient_evidence', async () => {
  const services = fixture({
    hitsRound2: [],
    ranking1: { ...ratingsRound1, followUpQueries: [] },
    decision: {
      verdict: 'supported',
      subClaimResults: [{ id: 'C1', claim: 'Apollo 11 于 1969 年登月。', verdict: 'supported', explanation: '记载于日志。', sourceIds: ['S1'] }],
      reasons: [{ explanation: '依据档案。', evidenceRefs: [{ sourceId: 'S1', quote: 'Completely fabricated sentence never present in source' }] }],
      limitations: '无。',
    },
  });
  const res = await checkClaim('Apollo 11 于 1969 年登月。', services);
  assert.equal(res.verdict, 'insufficient_evidence');
  assert.ok(res.warnings.some(w => w.includes('未能与对应来源正文匹配') || w.includes('未能在对应来源')));
});

test('sub-claim divergence overrides pure supported verdict to partially_true', async () => {
  const services = fixture({
    triage: {
      ...triageOk,
      subClaims: [
        { id: 'C1', text: 'Apollo 11 于 1969 年登月。', checkable: true, reason: '可核查。' },
        { id: 'C2', text: 'Apollo 11 降落在火星。', checkable: true, reason: '可核查。' },
      ],
    },
    ranking1: { ...ratingsRound1, followUpQueries: [] },
    decision: {
      verdict: 'supported',
      subClaimResults: [
        { id: 'C1', claim: 'Apollo 11 于 1969 年登月。', verdict: 'supported', explanation: '时间正确。', sourceIds: ['S1'] },
        { id: 'C2', claim: 'Apollo 11 降落在火星。', verdict: 'contradicted', explanation: '实际降落在月球。', sourceIds: ['S1'] },
      ],
      reasons: [{ explanation: '年份准确但地点有误。', evidenceRefs: [{ sourceId: 'S1', quote: 'Apollo 11 landed on the Moon on July 20, 1969' }] }],
      limitations: '无。',
    },
  });

  const res = await checkClaim('Apollo 11 于 1969 年降落在火星。', services);
  assert.equal(res.verdict, 'partially_true');
  assert.ok(res.warnings.some(w => w.includes('子主张')));
});

test('failed search, incomplete ranking, and fabricated source IDs reject cleanly', async () => {
  for (const services of [
    { ...fixture(), search: async () => { throw Error('检索失败'); } },
    fixture({ ranking1: { ratings: [ratingsRound1.ratings[0]], followUpQueries: [] } }),
    fixture({
      ranking1: { ...ratingsRound1, followUpQueries: [] },
      decision: {
        ...verdictOk,
        reasons: [{ explanation: '虚构来源。', evidenceRefs: [{ sourceId: 'S99', quote: 'abc' }] }],
      },
    }),
  ]) {
    await assert.rejects(checkClaim('说法', services));
  }
});

test('each level applies expected effort, retrieval pool, and follow-up settings', async () => {
  for (const [level, effort, chars, round1Calls, followUpCalls, candidatePool, sources] of [
    ['light', 'none', 1800, 2, 0, 6, 3],
    ['mild', 'low', 3200, 3, 2, 12, 6],
    ['heavy', 'high', 4800, 6, 3, 18, 10],
  ]) {
    const services = fixture({
      ranking1: { ...ratingsRound1, followUpQueries: [] },
      decision: {
        ...verdictOk,
        subClaimResults: [{ ...verdictOk.subClaimResults[0], sourceIds: ['S1'] }],
      },
    });
    await checkClaim('Apollo 11 于 1969 年登月。', services, { level });
    assert.ok(services.calls.every(c => c.effort === effort));
    assert.equal(services.searches[0].settings.chars, chars);
    assert.equal(services.searches[0].settings.calls, round1Calls);
    assert.equal(services.searches[0].settings.followUpCalls, followUpCalls);
    assert.equal(services.searches[0].settings.candidatePool, candidatePool);
    assert.equal(services.searches[0].settings.sources, sources);
  }
});

test('quoteMatchesSource handles punctuation normalization and ellipsis segments', () => {
  const src = { rawTitle: 'Report', rawExcerpt: 'The FDA approved mRNA-1273 in December 2020 with 1,200 participants.' };
  assert.equal(quoteMatchesSource('The FDA approved mRNA-1273 in December 2020', src), true);
  assert.equal(quoteMatchesSource('FDA approved mRNA 1273 ... 1200 participants', src), true);
  assert.equal(quoteMatchesSource('approved in 2025 with 99999 participants', src), false);
});

test('sufficiency bar checks cited sources only, and supported + insufficient sub-claim downgrades to partially_true', async () => {
  const services = fixture({
    hitsRound1: [
      { id: 'S1', url: 'https://corp.example/pr', domain: 'corp.example', title: 'Corp PR', rawExcerpt: 'Company claims drug cures X.' },
      { id: 'S2', url: 'https://who.int/background', domain: 'who.int', title: 'WHO 2024', rawExcerpt: 'General overview of disease X.' },
    ],
    ranking1: {
      ratings: [
        { id: 'S1', grade: 'moderate', sourceType: 'interested_party', stance: 'supports', originCluster: 'corp-pr', needsFullText: false, rationale: '公司自述公关稿。', title: 'Corp PR', note: '公司宣称药物有效。' },
        { id: 'S2', grade: 'high', sourceType: 'primary_record', stance: 'contextualizes', originCluster: 'who-bg', needsFullText: false, rationale: '权威背景资料。', title: 'WHO 2024', note: '介绍疾病背景。' },
      ],
      followUpQueries: [],
    },
    decision: {
      verdict: 'supported',
      subClaimResults: [{ id: 'C1', claim: '药物可治愈 X。', verdict: 'supported', explanation: '公司公关稿宣称有效。', sourceIds: ['S1'] }],
      reasons: [{ explanation: '公司发布声明称有效。', evidenceRefs: [{ sourceId: 'S1', quote: 'Company claims drug cures X.' }] }],
      limitations: '仅有利益相关方声明。',
    },
  });
  const res = await checkClaim('药物可治愈 X。', services);
  assert.equal(res.verdict, 'insufficient_evidence');

  const partialServices = fixture({
    triage: {
      ...triageOk,
      subClaims: [
        { id: 'C1', text: 'Apollo 11 于 1969 年登月。', checkable: true, reason: '可核查。' },
        { id: 'C2', text: '任务秘密耗资 9999 亿美元。', checkable: true, reason: '可核查。' },
      ],
    },
    ranking1: { ...ratingsRound1, followUpQueries: [] },
    decision: {
      verdict: 'supported',
      subClaimResults: [
        { id: 'C1', claim: 'Apollo 11 于 1969 年登月。', verdict: 'supported', explanation: '档案证实年份。', sourceIds: ['S1'] },
        { id: 'C2', claim: '任务秘密耗资 9999 亿美元。', verdict: 'insufficient_evidence', explanation: '未查到相关支出证据。', sourceIds: [] },
      ],
      reasons: [{ explanation: '登月年份已确认。', evidenceRefs: [{ sourceId: 'S1', quote: 'Apollo 11 landed on the Moon on July 20, 1969' }] }],
      limitations: '第二项子主张缺少证据。',
    },
  });
  const partialRes = await checkClaim('Apollo 11 于 1969 年登月且秘密耗资 9999 亿美元。', partialServices);
  assert.equal(partialRes.verdict, 'partially_true');
});
