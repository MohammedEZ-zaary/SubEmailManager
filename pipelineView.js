// Live pipeline of one queue: main actions on top, retry branch below, joined at the final report.
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs, text) => {
  const node = document.createElementNS(NS, tag);
  Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, value));
  if (text !== undefined) node.textContent = text;
  return node;
};
const clock = (from, to) => {
  const s = Math.max(0, Math.round(((to || Date.now()) - from) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const ACTIVE = ['starting', 'running'];

function describe(q, result, index, stage) {
  const current = ACTIVE.includes(q.phase) && q.stage === stage && q.index === index;
  if (current) return { tone: 'run', line: result && result.sent ? `${result.sent} sent` : 'Starting', since: result && result.startedAt };
  if (!result) return { tone: 'wait', line: ACTIVE.includes(q.phase) ? 'Waiting' : 'Not run' };
  if (result.state === 'skipped') return { tone: 'ok', line: `All ${result.skipped} already done` };
  if (result.state === 'stopped') return { tone: 'bad', line: 'Stopped' };
  if (result.state === 'unchecked') return { tone: 'warn', line: 'Not fully checked' };
  if (result.state !== 'done') return { tone: 'bad', line: 'Not run' };
  return { tone: result.failed.length ? 'warn' : 'ok', line: `${result.ok} OK, ${result.failed.length} failed` };
}

function node(root, x, y, title, info) {
  const group = svg('g', { class: `pl-node pl-${info.tone}` });
  group.append(svg('title', {}, title), svg('rect', { x, y, width: 140, height: 56, rx: 12 }),
    svg('circle', { cx: x + 16, cy: y + 20, r: 5 }),
    svg('text', { x: x + 28, y: y + 24, class: 'pl-title' }, title.length > 15 ? `${title.slice(0, 14)}…` : title),
    svg('text', { x: x + 12, y: y + 44, class: 'pl-line' }, info.line));
  if (info.since) group.append(svg('text', { x: x + 130, y: y + 44, class: 'pl-line pl-time', 'data-since': info.since, 'text-anchor': 'end' }, clock(info.since)));
  root.append(group);
}

// One SVG per row of steps; the final report ends the last row.
function draw(q, perRow) {
  const n = q.items.length;
  const x = (col) => 8 + col * 172;
  const rows = [];
  for (let first = 0; first < n; first += perRow) {
    const steps = q.items.map((_, i) => i).slice(first, first + perRow);
    const last = first + perRow >= n;
    const retried = steps.filter((i) => q.steps[i] && q.steps[i].failed && q.steps[i].failed.length);
    const width = x(perRow) + 156;
    const height = retried.length ? 180 : 76;
    const root = svg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Queue pipeline' });
    const line = (d, dashed) => root.append(svg('path', { d, class: `pl-link${dashed ? ' is-branch' : ''}` }));
    steps.forEach((i, col) => {
      line(`M${x(col) + 140} 36 H${x(col + 1)}`);
      node(root, x(col), 8, q.items[i].name, describe(q, q.steps[i], i, 'main'));
    });
    retried.forEach((i, pos) => {
      const col = i - first;
      line(`M${x(col) + 40} 64 C${x(col) + 40} 100 ${x(col) + 76} 80 ${x(col) + 76} 116`, true);
      if (pos > 0) line(`M${x(retried[pos - 1] - first) + 156} 144 H${x(col) + 16}`);
      node(root, x(col) + 16, 116, `Retry ${q.items[i].name}`, q.retries[i] || q.stage === 'retry'
        ? describe(q, q.retries[i], i, 'retry')
        : { tone: 'wait', line: `${q.steps[i].failed.length} emails` });
    });
    if (last) {
      const end = x(steps.length);
      if (retried.length) line(`M${x(retried[retried.length - 1] - first) + 156} 144 C${end + 40} 144 ${end + 70} 112 ${end + 70} 64`);
      const active = ACTIVE.includes(q.phase);
      node(root, end, 8, 'Final report', { tone: q.phase === 'done' ? 'ok' : active ? 'wait' : 'bad', line: q.phase === 'done' ? 'Ready' : active ? 'Waiting' : q.phase });
    }
    rows.push(root);
  }
  return rows;
}

// Emails still failing per action: the retry result when there is one, otherwise the first run.
function stillFailing(q) {
  return q.items.map((item, i) => {
    const retry = q.retries[i];
    const source = retry && (retry.state === 'done' || retry.state === 'unchecked') ? retry : q.steps[i];
    return { item, emails: (source && source.failed) || [] };
  }).filter((row) => row.emails.length);
}

setInterval(() => {
  document.querySelectorAll('.pl-time').forEach((t) => { t.textContent = clock(Number(t.getAttribute('data-since'))); });
}, 1000);

module.exports = { draw, stillFailing };
