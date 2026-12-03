const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const predicate = /^(?:是|都是|不是|并非|为|有|位于|属于|登陆|登上|到达|建于|建成|成立|发布|发明|发现|造成|导致|增加|超过|达到|占|包含|包括|发生|拥有|获得|成为|支持|证明|覆盖|等于|环绕|围绕|沸腾|出现|推出|完成|始于|建造|is|are|was|were|has|have|had|can|does|did|land(?:s|ed)?|orbit(?:s|ed)?|cause(?:s|d)?|contain(?:s|ed)?|invent(?:s|ed)?|discover(?:s|ed)?|reach(?:es|ed)?|boil(?:s|ed)?)$/i;
const join = words => words.join(' ').replace(/\s+(?=[％%])/g, '').replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
const clean = s => s.trim().replace(/\s+/g, ' ').slice(0, 100);

// A small, inspectable grammatical heuristic. Unknown predicates are left empty.
export function extractRoles(claim) {
  const clause = claim.split(/[。！？!?；;\n]/u).find(s => s.trim()) || claim;
  const words = [...segmenter.segment(clause)].filter(s => s.isWordLike || /^[%％]$/.test(s.segment)).map(s => s.segment);
  const weak = /^(?:是|都是|不是|为|有|is|are|was|were|has|have|had|can|does|did)$/i;
  let i = words.findIndex(w => predicate.test(w) && !weak.test(w));
  if (i < 0) i = words.findIndex(w => predicate.test(w));
  if (i < 0) return { subject: clean(join(words.slice(0, 12))), verb: '', object: '' };
  let start = i;
  while (start > 0 && /^(?:不|未|没|没有|从未|并非|并不|不会|会|能|总是|都|从不|does|did|do|never|not)$/i.test(words[start - 1])) start--;
  const before = words.slice(0, start);
  const modifier = before.findIndex((word, j) => j > 0 && /^(?:于|在|自|从)$/.test(word));
  return {
    ...(modifier >= 0 ? { modifier: clean(join(before.slice(modifier))) } : {}),
    subject: clean(join((modifier < 0 ? before : before.slice(0, modifier)).slice(-10))),
    verb: clean(join(words.slice(start, i + 1))),
    object: clean(join(words.slice(i + 1, i + 13))),
  };
}

export function keywordPlan(roles, expansions, limit) {
  const terms = new Map();
  function add(term, origin, context = '') {
    const keyword = clean(term);
    if (!keyword) return;
    const key = keyword.toLowerCase();
    if (terms.has(key)) {
      const origins = terms.get(key).origins;
      if (!origins.includes(origin)) origins.push(origin);
    } else if (terms.size < limit) {
      terms.set(key, { keyword, origins: [origin], query: [keyword, context].filter(Boolean).join(' ') });
    }
  }
  add(roles.subject, 'rule', roles.verb);
  add(roles.object, 'rule', roles.subject);
  add(roles.verb, 'rule', [roles.subject, roles.modifier, roles.object].filter(Boolean).join(' '));
  for (const term of expansions) {
    const dateOnly = /^[\s\d.,年月日世纪年代一二三四五六七八九〇零十百千至—–%-]+$/u.test(term);
    add(term, 'model', dateOnly ? roles.subject : '');
  }
  return [...terms.values()];
}
