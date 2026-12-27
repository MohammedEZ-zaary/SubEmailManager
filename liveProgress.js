// Progress per sub list of the running step, read from the emails named in the worker's log.
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const lower = (value) => String(value || '').trim().toLowerCase();
const EMAIL = /[^\s;,<>()[\]"'|:=]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

function bar(name, done, total, current) {
  const percent = total ? Math.round((done / total) * 100) : 0;
  const row = el('div', `lp-row${current ? ' is-current' : ''}`);
  const track = el('div', 'lp-track');
  const fill = el('div', 'lp-fill');
  fill.style.width = `${percent}%`;
  track.append(fill);
  row.append(el('span', 'lp-name', name), track, el('strong', 'lp-value', `${percent}%`), el('span', 'lp-count', `${done}/${total}`));
  return row;
}

// lists: the queue's sub lists. result: the running step (emails = what was sent; seen is kept on it).
function paint(box, lists, result, logLines) {
  const sent = new Set(result.emails || []);
  const seen = new Set(result.seen || []);
  logLines.forEach((line) => (String(line).match(EMAIL) || []).forEach((found) => {
    const email = lower(found.replace(/\.+$/, ''));
    if (!sent.has(email)) return;
    seen.add(email);
    result.current = email;
  }));
  result.seen = [...seen];

  if (!seen.size) {
    box.replaceChildren(el('p', 'ra-hint', 'Waiting for the worker log to name an email. If it never does, progress per sub list cannot be shown.'));
    return;
  }
  const taken = new Set();
  const groups = lists.map((list) => {
    const emails = list.emails.map((record) => lower(record.email)).filter((email) => sent.has(email) && !taken.has(email));
    emails.forEach((email) => taken.add(email));
    return { name: list.name || 'Untitled list', emails };
  }).filter((group) => group.emails.length);
  const current = groups.find((group) => group.emails.includes(result.current));
  box.replaceChildren(
    el('p', 'lp-head', current ? `Working on ${current.name} · ${result.current}` : 'Working'),
    bar('All emails reached', seen.size, sent.size),
    ...groups.map((group) => bar(group.name, group.emails.filter((email) => seen.has(email)).length, group.emails.length, group === current))
  );
}

module.exports = { paint };
