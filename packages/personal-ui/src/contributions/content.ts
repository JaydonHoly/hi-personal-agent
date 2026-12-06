import { element } from '../shell/dom.js';

export function markdown(text: string) {
  const page = element('article', 'document-page');
  let block: string[] = [];
  let code: string[] | undefined;
  let list: HTMLUListElement | undefined;
  const flush = () => {
    if (block.length) page.append(element('p', '', block.join('\n')));
    block = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('```')) {
      flush(); list = undefined;
      if (code) { page.append(element('pre', '', code.join('\n'))); code = undefined; }
      else code = [];
      continue;
    }
    if (code) { code.push(line); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (heading) {
      flush(); list = undefined;
      page.append(element(heading[1].length === 1 ? 'h2' : 'h3', '', heading[2]));
    } else if (bullet) {
      flush();
      if (!list) { list = element('ul'); page.append(list); }
      list.append(element('li', '', bullet[1]));
    } else if (!line.trim()) {
      flush(); list = undefined;
    } else {
      list = undefined; block.push(line);
    }
  }
  if (code) page.append(element('pre', '', code.join('\n')));
  flush();
  return page;
}

export function csv(text: string) {
  const data = text.trim().split(/\r?\n/).map(line => line.split(','));
  if (data.length < 2 || data.length > 300 || data[0].length > 16 || /"/.test(text) ||
    data.some(row => row.length !== data[0].length)) return element('pre', 'log-content', text);
  const view = element('section', 'data-view');
  const table = element('table', 'data-table');
  const header = table.createTHead().insertRow();
  for (const field of data[0]) {
    const cell = element('th', '', field);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  for (const row of data.slice(1)) {
    const tr = body.insertRow();
    for (const value of row) tr.append(element('td', '', value));
  }
  const points = data.slice(1).map(row => row.map(value => value.trim() ? Number(value) : NaN));
  if (points.length > 1 && points[0].length === 2 && points.every(row => row.every(Number.isFinite))) {
    const chart = element('canvas');
    chart.width = 580;
    chart.height = 210;
    chart.setAttribute('role', 'img');
    chart.setAttribute('aria-label', data[0].join('与') + '的曲线');
    const draw = chart.getContext('2d');
    if (draw) {
      const x = points.map(point => point[0]), y = points.map(point => point[1]);
      const left = Math.min(...x), bottom = Math.min(...y);
      const dx = Math.max(...x) - left || 1, dy = Math.max(...y) - bottom || 1;
      draw.strokeStyle = '#b5c5df';
      draw.strokeRect(20, 14, 540, 176);
      draw.beginPath();
      draw.strokeStyle = '#4264ba';
      draw.lineWidth = 2.5;
      points.forEach(([a, b], i) => {
        const px = 20 + (a - left) / dx * 540, py = 190 - (b - bottom) / dy * 176;
        if (i === 0) draw.moveTo(px, py);
        else draw.lineTo(px, py);
      });
      draw.stroke();
      const detail = element('details');
      detail.append(element('summary', '', '原始数据'), table);
      view.append(chart, detail);
      return view;
    }
  }
  view.append(table);
  return view;
}
