// This function also runs by value in the frame that supplied a context-menu selection.
globalThis.readClaimContext = function readClaimContext(claim) {
  const selection = document.getSelection();
  const normalize = text => text.replace(/\s+/gu, ' ').trim();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1 ||
      normalize(selection.toString()) !== normalize(claim)) return;
  const range = selection.getRangeAt(0);
  const element = node => node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  const common = element(range.commonAncestorContainer);
  if (!common || common.getRootNode() !== document) return;
  const root = common.closest('article,main,[role="main"],[role="article"],dialog') || document.body;
  if (!root?.contains(range.startContainer) || !root.contains(range.endContainer)) return;
  const excluded = 'script,style,noscript,template,input,textarea,select,button,form,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[hidden],[inert],[aria-hidden="true"],nav,aside,footer';
  function visible(el) {
    const parent = el.parentElement;
    if (parent?.tagName === 'DETAILS' && !parent.open && el !== parent.querySelector(':scope > summary')) return false;
    if (el === globalThis.claimCheckPanel || el.matches(excluded)) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility === 'visible' && style.contentVisibility !== 'hidden' && style.opacity !== '0';
  }
  for (const boundary of [range.startContainer, range.endContainer]) {
    for (let el = element(boundary); el; el = el.parentElement) if (!visible(el)) return;
  }

  // Traverse outwards from the exact two DOM offsets, pruning unrelated subtrees.
  function nearby(start, offset, backwards) {
    const child = node => backwards ? node.lastChild : node.firstChild;
    const sibling = node => backwards ? node.previousSibling : node.nextSibling;
    function advance(node) {
      while (node && node !== root) {
        if (sibling(node)) return sibling(node);
        node = node.parentNode;
      }
      return null;
    }
    const limit = 600;
    let text = '', lastBlock, node = start, steps = 0;
    function append(value, parent) {
      const block = parent.closest('p,div,li,td,th,blockquote,h1,h2,h3,h4,h5,h6,section,article,main,body');
      const gap = lastBlock && block !== lastBlock ? ' ' : '';
      const fragment = (backwards ? value.slice(-limit) : value.slice(0, limit)).replace(/\s+/gu, ' ');
      text = backwards ? fragment + gap + text : text + gap + fragment;
      lastBlock = block;
    }
    if (start.nodeType === Node.TEXT_NODE) {
      const count = backwards ? Math.min(offset, limit) : limit;
      append(start.substringData(backwards ? offset - count : offset, count), start.parentElement);
      node = advance(start);
    } else {
      node = start.childNodes[backwards ? offset - 1 : offset] || advance(start);
    }
    while (node && steps++ < 400 && text.length < limit) {
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        if (parent.tagName !== 'DETAILS' || parent.open) append(node.data, parent);
      }
      else if (node.nodeType === Node.ELEMENT_NODE && visible(node)) {
        if (node.tagName === 'BR') text = backwards ? ' ' + text : text + ' ';
        if (child(node)) { node = child(node); continue; }
      }
      node = advance(node);
    }
    return normalize(backwards ? text.slice(-limit) : text.slice(0, limit));
  }
  const before = nearby(range.startContainer, range.startOffset, true);
  const after = nearby(range.endContainer, range.endOffset, false);
  const title = normalize(document.title).slice(0, 160);
  if (before || after || title) return { title, before, after };
};
