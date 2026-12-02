// Runs in the page's isolated extension world; only colors and geometry leave it.
function measurePageColors() {
  const { innerWidth: width, innerHeight: height } = window;
  const panel = globalThis.claimCheckPanel;
  const box = panel?.isConnected ? panel.getBoundingClientRect() : null;
  const excluded = box && [box.left / width, box.top / height, box.right / width, box.bottom / height];
  const styles = new Map();
  const style = el => {
    if (!styles.has(el)) styles.set(el, getComputedStyle(el));
    return styles.get(el);
  };
  const backgrounds = new Map(), textColors = new Map();
  const vote = (map, color, weight) => map.set(color, (map.get(color) || 0) + weight);
  const top = (map, fallback) => [...map].sort((a, b) => b[1] - a[1])[0]?.[0] || fallback;
  const body = document.body || document.documentElement;
  const transparent = c => c === 'rgba(0, 0, 0, 0)' || c === 'transparent';
  const darkCanvas = style(body).colorScheme === 'dark' ||
    (style(body).colorScheme.includes('dark') && matchMedia('(prefers-color-scheme: dark)').matches);
  const canvas = darkCanvas ? '#121212' : '#ffffff';
  const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  const surfaces = new Map();
  function surfaceOf(el) {
    if (!el) return canvas;
    if (surfaces.has(el)) return surfaces.get(el);
    const layer = style(el).backgroundColor;
    let color = layer;
    if (transparent(layer)) color = surfaceOf(el.parentElement);
    else if (!/^rgb\(\d+, \d+, \d+\)$/.test(layer)) {
      pixel.fillStyle = surfaceOf(el.parentElement);
      pixel.fillRect(0, 0, 1, 1);
      pixel.fillStyle = layer;
      pixel.fillRect(0, 0, 1, 1);
      const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data;
      color = 'rgb(' + [r, g, b].join(', ') + ')';
    }
    surfaces.set(el, color);
    return color;
  }
  const defaultBg = surfaceOf(body);

  // Equal-area viewport cells weight broad surfaces above small decorative elements.
  const candidates = new Set();
  for (let row = 0; row < 22; row++) {
    for (let col = 0; col < 24; col++) {
      const x = (col + 0.5) * width / 24, y = (row + 0.5) * height / 22;
      let el = document.elementFromPoint(x, y);
      if (panel && el === panel) el = document.elementsFromPoint(x, y).find(e => e !== panel);
      if (!el) continue;
      candidates.add(el);
      const nearest = document.caretRangeFromPoint(x, y)?.startContainer;
      if (nearest?.nodeType === Node.TEXT_NODE && nearest.parentElement) candidates.add(nearest.parentElement);
      const rootCanvas = el === document.documentElement && transparent(style(el).backgroundColor);
      vote(backgrounds, rootCanvas ? defaultBg : surfaceOf(el), 1);
    }
  }

  // Count the visible line boxes of direct text nodes, once per node. Sampling
  // their surface avoids giving an empty wrapper or a large menu a text vote.
  const range = document.createRange();
  for (const el of candidates) {
    const s = style(el);
    if (s.visibility !== 'visible' || s.opacity === '0') continue;
    for (const node of el.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        const left = Math.max(0, r.left), right = Math.min(width, r.right);
        const upper = Math.max(0, r.top), lower = Math.min(height, r.bottom);
        if (right <= left || lower <= upper) continue;
        const hit = document.elementsFromPoint((left + right) / 2, (upper + lower) / 2).find(e => e !== panel);
        if (hit !== el && !el.contains(hit)) continue;
        const ink = s.webkitTextFillColor || s.color;
        if (!transparent(ink)) vote(textColors, ink, (right - left) * (lower - upper));
      }
    }
  }
  // Collect signals from independent UI roles. Repeated links in an article
  // should not outweigh the site's own wordmark or selected navigation item.
  const signals = [], logoRegions = [];
  const seen = new Set();
  function gather(selector, role, limit) {
    let count = 0;
    for (const el of document.querySelectorAll(selector)) {
      if (seen.has(el) || el === panel) continue;
      const r = el.getBoundingClientRect();
      const left = Math.max(0, r.left), right = Math.min(width, r.right);
      const up = Math.max(0, r.top), down = Math.min(height, r.bottom);
      if (right <= left || down <= up) continue;
      const s = style(el);
      if (s.visibility !== 'visible' || s.opacity === '0') continue;
      const hit = document.elementsFromPoint((left + right) / 2, (up + down) / 2).find(e => e !== panel);
      if (!hit || (!el.contains(hit) && !hit.contains(el))) continue;
      seen.add(el);
      const colors = new Set();
      const paint = node => {
        const st = style(node);
        if (node instanceof SVGElement) {
          colors.add(st.fill);
          colors.add(st.stroke);
        } else {
          if (node.textContent.trim()) colors.add(st.color);
          colors.add(st.backgroundColor);
          if (st.borderBottomStyle !== 'none') colors.add(st.borderBottomColor);
        }
      };
      paint(el);
      if (role === 'logo' || role === 'active') {
        for (const child of [...el.querySelectorAll('svg, path, use, span')].slice(0, 12)) paint(child);
      }
      if (role === 'logo' && logoRegions.length < 6 && r.width * r.height < width * height * 0.18) {
        logoRegions.push([left / width, up / height, right / width, down / height]);
      }
      signals.push({ role, colors: [...colors].filter(c => c && c !== 'none' && !transparent(c)) });
      if (++count === limit) break;
    }
  }
  gather('[class*="logo" i], [id*="logo" i], img[alt*="标志"], img[alt*="logo" i], img[src*="logo" i], [aria-label*="logo" i], header a[href="/"], [role="banner"] a[href="/"]', 'logo', 10);
  gather('[aria-current]:not([aria-current="false"]), [aria-selected="true"], nav .active, header [class*="active" i]', 'active', 16);
  gather('header button, nav a, [role="navigation"] a, header a, [role="tab"]', 'navigation', 28);
  gather('button, [role="button"], input[type="submit"], a[href]', 'control', 48);
  const meta = [...document.querySelectorAll('meta[name="theme-color" i]')].find(el => !el.media || matchMedia(el.media).matches);
  if (meta) signals.push({ role: 'meta', colors: [meta.content] });
  return { background: top(backgrounds, defaultBg), ink: top(textColors, style(body).color), excluded, signals, logoRegions };
}

// Sample the visible pixels locally so gradients, background images and canvas
// surfaces count too. Narrow color bins group neighboring shades in photographs.
async function pageTheme(tab) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: measurePageColors });
  let background = result.background;
  if (tab.active) {
    try {
      const activeId = async () => (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]?.id;
      if (await activeId() === tab.id) {
        const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        if (await activeId() === tab.id) {
          const measured = await screenshotColors(image, result.excluded, result.logoRegions);
          background = measured.background || background;
          for (const color of measured.logos) result.signals.push({ role: 'artwork', colors: [color] });
        }
      }
    } catch { /* When capture is unavailable or rate-limited, use the measured surfaces. */ }
  }
  return panelPalette(background, result.signals, result.ink);
}

function panelPalette(surface, signals, fallback) {
  const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  function rgb(color) {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = surface;
    ctx.fillRect(0, 0, 1, 1);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }
  const bg = rgb(surface);
  const roles = { logo: 8, artwork: 12, active: 7, navigation: 3, control: 2, meta: 6 };
  const votes = new Map(), parsed = new Map();
  for (const {role, colors} of signals) {
    for (const color of colors) {
      if (!parsed.has(color)) parsed.set(color, rgb(color));
      const channels = parsed.get(color);
      const chroma = Math.max(...channels) - Math.min(...channels);
      if (chroma < 32 || Math.max(...channels.map((v,i) => Math.abs(v - bg[i]))) < 40) continue;
      const key = channels.join(', ');
      if ((role === 'control' || role === 'navigation') && (key === '0, 0, 238' || key === '85, 26, 139')) continue;
      if (!votes.has(key)) votes.set(key, { channels, roles: new Map() });
      const entry = votes.get(key);
      entry.roles.set(role, Math.min(3, (entry.roles.get(role) || 0) + 1));
    }
  }
  let best, highest = 0;
  for (const entry of votes.values()) {
    let score = 0;
    for (const [role, count] of entry.roles) score += roles[role] + (count - 1) * 0.5;
    if (score > highest) { highest = score; best = entry.channels; }
  }
  // Prefer black for reading wherever its contrast against the actual surface reaches 4.5:1.
  const [r, g, b] = bg.map(value => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return {
    '--claim-surface': surface,
    '--claim-ink': luminance >= 0.175 ? '#000000' : '#ffffff',
    '--claim-accent': 'rgb(' + (best || rgb(fallback)).join(', ') + ')',
  };
}

function logoPaint(bitmap, region, excluded) {
  const [l, t, r, b] = region;
  const size = 48;
  const ctx = new OffscreenCanvas(size, size).getContext('2d');
  ctx.drawImage(bitmap, l * bitmap.width, t * bitmap.height, (r-l) * bitmap.width, (b-t) * bitmap.height, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const colors = new Map();
  for (let i = 0; i < size * size; i++) {
    const x = l + (i % size + 0.5) * (r-l) / size, y = t + (Math.floor(i/size) + 0.5) * (b-t) / size;
    if (excluded && x >= excluded[0] && x < excluded[2] && y >= excluded[1] && y < excluded[3]) continue;
    const [red, green, blue] = data.subarray(i*4, i*4+3);
    if (Math.max(red, green, blue) - Math.min(red, green, blue) < 32) continue;
    const color = 'rgb(' + [red, green, blue].join(', ') + ')';
    colors.set(color, (colors.get(color) || 0) + 1);
  }
  const winner = [...colors].sort((a,b) => b[1]-a[1])[0];
  return winner && winner[1] >= 4 ? winner[0] : null;
}
async function screenshotColors(image, excluded, logoRegions) {
  const bitmap = await createImageBitmap(await (await fetch(image)).blob());
  const width = 128, height = Math.max(1, Math.min(256, Math.round(width * bitmap.height / bitmap.width)));
  const ctx = new OffscreenCanvas(width, height).getContext('2d');
  ctx.imageSmoothingEnabled = false;
  let logos;
  try {
    logos = logoRegions.map(region => logoPaint(bitmap, region, excluded)).filter(Boolean);
    ctx.drawImage(bitmap, 0, 0, width, height);
  } finally { bitmap.close(); }
  const { data } = ctx.getImageData(0, 0, width, height);
  const bins = new Map();
  let largest;
  for (let i = 0; i < width * height; i++) {
    const x = (i % width + 0.5) / width, y = (Math.floor(i / width) + 0.5) / height;
    if (excluded && x >= excluded[0] && y >= excluded[1] && x < excluded[2] && y < excluded[3]) continue;
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    const key = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
    if (!bins.has(key)) bins.set(key, { total: 0, colors: new Map() });
    const bin = bins.get(key);
    const rgb = (r << 16) | (g << 8) | b;
    bin.colors.set(rgb, (bin.colors.get(rgb) || 0) + 1);
    bin.total++;
    if (!largest || bin.total > largest.total) largest = bin;
  }
  if (!largest) return { background: null, logos };
  const [rgb] = [...largest.colors].sort((a, b) => b[1] - a[1])[0];
  return { background: '#' + rgb.toString(16).padStart(6, '0'), logos };
}
