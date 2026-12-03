// Thresholds are explicit policy choices. All comparisons use unrounded values.
export const policy = Object.freeze({ minimumRank: 2.5, high: 4, medium: 2 });
const absolute = /百分之百|毫无例外|绝无例外|无一例外|绝不可能|毫无疑问|必然|从不|永远|一律|所有|绝对|全部|总是|100\s*[%％]|\b(?:always|never|everyone|every single|without exception|guaranteed|undoubtedly)\b/giu;

export function rankEvidence(sources, ratings, equivalentSources) {
  const unrated = [];
  const ranked = [];
  for (const s of sources) {
    const r = ratings.get(s.id);
    if (r.unavailable) {
      unrated.push({ ...s, title: '来源' + s.id.slice(1), notes: [], selection: 'unrated', rationale: r.unavailable,
        score: null, equivalentSourceIds: equivalentSources.get(s.id) });
      continue;
    }
    const markers = [...new Set((s.title + '\n' + s.notes.join('\n')).match(absolute) || [])];
    const bias = markers.length ? -0.5 : 0;
    const equivalentSourceIds = equivalentSources.get(s.id);
    const score = r.reliability * equivalentSourceIds.length + bias;
    ranked.push({ ...s, excerpts: s.notes, title: r.title, notes: [r.note], rationale: r.rationale,
      equivalentSourceIds, reliability: r.reliability, bias, markers, score, weight: Math.max(0, Math.min(5, score)),
      grade: r.reliability >= 4 ? 'high' : r.reliability >= 2 ? 'moderate' : 'low' });
  }
  ranked.sort((a, b) => b.score - a.score);
  let previous, place;
  for (const [index, s] of ranked.entries()) {
    if (s.score !== previous) place = index + 1;
    previous = s.score;
    s.place = place;
  }
  return ranked.concat(unrated);
}

export function selectEvidence(ranked, limit) {
  return ranked.map((s, i) => ({
    ...s, selection: s.selection === 'unrated' ? 'unrated' : s.score < policy.minimumRank ? 'below' : i >= limit ? 'limit' : 'eligible',
  }));
}

export const percentageClaim = /[%％]|百分之|千分之|[一二三四五六七八九十两半\d]成|\bper\s?cent\b/iu;
export const quantity = /\d+(?:[.,]\d+)?\s*(?:[%％‰]|percent\b|per cent\b|out of\b|in\s+\d|of\s+\d|\/\s*\d|respondents\b|households\b)|(?:百分之|千分之|分之)[零〇一二两三四五六七八九十百千万\d]|[一二三四五六七八九十两半\d]成|[\d一二三四五六七八九十百千]+\s*(?:家|位|人|户|份|例|个|名|次)|\b(?:half|none|one in ten|nine in ten)\b|一半|过半|不到半数|无人|无一|没有一[人家户]/iu;
export function evidencePassages(excerpts) {
  const passages = [];
  for (const excerpt of excerpts) {
    for (const sentence of excerpt.split(/(?<=[。！？!?])|(?<=\.)\s+|[\r\n]+/u)) {
      const text = sentence.trim();
      for (let i = 0; i < text.length; i += 420) passages.push(text.slice(i, i + 420));
    }
  }
  return passages;
}

export function groundAssessment(claim, source, row) {
  const quote = evidencePassages(source.excerpts)[row.passage - 1] || '';
  if (row.authenticity < 0) return { authenticity: null, explanation: row.explanation, quote };
  if (!quote) return { authenticity: null, explanation: '在该来源的检索摘录中无法定位判定所引用的原句。', quote: '' };
  if (percentageClaim.test(claim) && !row.comparable) return { authenticity: null, explanation: '引用原文与说法的对象、时间或统计口径不一致。', quote };
  if (percentageClaim.test(claim) && !quantity.test(quote)) {
    return { authenticity: null, explanation: '引用原文缺少能核对该比例的数量依据。', quote };
  }
  return { authenticity: row.authenticity, explanation: row.explanation, quote };
}

export function weightedVerdict(sources) {
  let totalWeight = 0, weightedSum = 0;
  for (const s of sources) {
    const authenticity = s.assessment?.authenticity;
    if (authenticity == null) continue;
    totalWeight += s.weight;
    weightedSum += s.weight * authenticity;
  }
  if (!totalWeight) return { score: null, totalWeight, weightedSum, band: 'unknown', verdict: 'insufficient_evidence' };
  const score = weightedSum / totalWeight;
  const totals = { score, totalWeight, weightedSum };
  if (score >= policy.high) return { ...totals, band: 'high', verdict: 'supported' };
  if (score >= policy.medium) return { ...totals, band: 'medium', verdict: 'mixed' };
  return { ...totals, band: 'low', verdict: 'contradicted' };
}
