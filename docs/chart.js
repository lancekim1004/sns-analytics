// 선 그래프(SVG). 손가락이나 마우스 위치에서 가장 가까운 날짜에 세로선이 붙고, 그래프 위 읽기 줄에 그날 값이 나온다.
// 보안 정책상 style 속성을 쓸 수 없어 색과 굵기는 styles.css 의 클래스로 준다.
const NS = 'http://www.w3.org/2000/svg';
const HEIGHT = 180;
const MARGIN = { top: 12, right: 14, bottom: 26 };

function el(name, attrs = {}, parent) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  parent?.appendChild(node);
  return node;
}

// 깔끔한 눈금(1, 2, 5 단위)을 고른다.
function niceTicks(lo, hi, count = 4) {
  const span = hi - lo || 1;
  const raw = span / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw);
  const start = Math.floor(lo / step) * step;
  const ticks = [];
  for (let v = start; v <= hi + step * 0.5; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  if (ticks.at(-1) < hi) ticks.push(ticks.at(-1) + step);
  return ticks;
}

/**
 * @param {HTMLElement} host 그래프를 넣을 칸. 폭을 이 칸에 맞춘다.
 * @param {{ keys: string[], series: { name: string, cls: string, values: (number|null)[] }[],
 *   axisLabel: (key: string, i: number) => string, readoutLabel: (key: string, i: number) => string,
 *   fmt: (n: number|null) => string, zeroBased: boolean, title: string }} spec
 */
export function mountLineChart(host, spec) {
  const { keys, series, axisLabel, readoutLabel, fmt, zeroBased, title } = spec;
  host.replaceChildren();
  const readout = document.createElement('div');
  readout.className = 'readout';
  host.appendChild(readout);

  const width = Math.max(240, host.clientWidth);
  const all = series.flatMap((s) => s.values).filter((v) => v != null);
  let lo = zeroBased ? 0 : Math.min(...all);
  let hi = Math.max(...all);
  if (lo === hi) { hi = lo + (lo === 0 ? 5 : Math.abs(lo) * 0.2); if (!zeroBased) lo = Math.max(0, lo - (hi - lo)); }
  const ticks = niceTicks(lo, hi);
  lo = ticks[0];
  hi = ticks.at(-1);
  const left = 10 + Math.max(...ticks.map((t) => fmt(t).length)) * 7;
  const plotW = width - left - MARGIN.right;
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const x = (i) => left + (keys.length === 1 ? plotW / 2 : (i * plotW) / (keys.length - 1));
  const y = (v) => MARGIN.top + plotH - ((v - lo) / (hi - lo)) * plotH;

  const svg = el('svg', { width, height: HEIGHT, viewBox: `0 0 ${width} ${HEIGHT}`, role: 'img', 'aria-label': title }, host);
  for (const t of ticks) {
    el('line', { class: 'grid', x1: left, x2: width - MARGIN.right, y1: y(t), y2: y(t) }, svg);
    el('text', { class: 'tick', x: left - 6, y: y(t) + 4, 'text-anchor': 'end' }, svg).textContent = fmt(t);
  }
  const labelAt = [0, keys.length - 1];
  if (keys.length >= 5) labelAt.splice(1, 0, Math.floor((keys.length - 1) / 2));
  for (const i of new Set(labelAt)) {
    const anchor = keys.length === 1 ? 'middle' : i === 0 ? 'start' : i === keys.length - 1 ? 'end' : 'middle';
    el('text', { class: 'tick', x: x(i), y: HEIGHT - 8, 'text-anchor': anchor }, svg).textContent = axisLabel(keys[i], i);
  }

  const cross = el('line', { class: 'crosshair', x1: 0, x2: 0, y1: MARGIN.top, y2: MARGIN.top + plotH, visibility: 'hidden' }, svg);
  for (const s of series) {
    let d = '';
    s.values.forEach((v, i) => {
      if (v == null) return;
      d += `${i > 0 && s.values[i - 1] != null ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    if (d) el('path', { class: `line s-${s.cls}`, d }, svg);
    const known = s.values.map((v, i) => [v, i]).filter(([v]) => v != null);
    // 점이 적으면 모든 점을, 많으면 마지막 점만 찍는다.
    const marks = known.length <= 14 ? known : known.slice(-1);
    for (const [v, i] of marks) el('circle', { class: `mark f-${s.cls}`, cx: x(i), cy: y(v), r: 4 }, svg);
  }

  function show(i) {
    cross.setAttribute('x1', x(i));
    cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', 'visible');
    readout.replaceChildren();
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = readoutLabel(keys[i], i);
    readout.appendChild(when);
    for (const s of series) {
      const item = document.createElement('span');
      item.className = 'item';
      const key = document.createElement('i');
      key.className = `key k-${s.cls}`;
      const value = document.createElement('b');
      value.textContent = fmt(s.values[i]);
      item.append(key, value);
      if (series.length > 1) item.append(` ${s.name}`);
      readout.appendChild(item);
    }
  }
  const lastKnown = Math.max(...series.map((s) => s.values.findLastIndex((v) => v != null)));
  show(lastKnown >= 0 ? lastKnown : keys.length - 1);

  // 표시 영역 전체가 터치 대상이다. 가장 가까운 날짜로 붙는다.
  const hit = el('rect', { class: 'hit', x: left - 8, y: 0, width: plotW + 16, height: HEIGHT, fill: 'transparent' }, svg);
  const pick = (e) => {
    const box = svg.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * width;
    const i = keys.length === 1 ? 0 : Math.round(((px - left) / plotW) * (keys.length - 1));
    show(Math.min(keys.length - 1, Math.max(0, i)));
  };
  hit.addEventListener('pointerdown', pick);
  hit.addEventListener('pointermove', pick);
}
