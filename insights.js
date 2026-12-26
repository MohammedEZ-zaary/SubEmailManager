// Insights page: Today's summary, Bad rate and Needs attention.
const STALE_DAYS = 30;
const ROWS = 10;
const MAX_SHOWN = 200;

let rateBy = 'list'; // 'list' | 'tag'
let showAllRates = false;
let openIssue = '';

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (className, text, onClick) => {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
};
const dayOf = (value) => (/^\d{4}-\d{2}-\d{2}/.exec(String(value || '')) || [''])[0];
const dayAgo = (count) => {
  const date = new Date();
  date.setDate(date.getDate() - count);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const records = (lists) => lists.flatMap((list) => ((list.data && list.data.email_list) || []).map((record) => ({ record, list })));
const lower = (value) => String(value || '').trim().toLowerCase();

function panel(title, hint) {
  const node = el('section', 'panel');
  const head = el('div', 'panel-heading');
  const text = el('div');
  text.append(el('h2', '', title), el('p', 'panel-hint', hint));
  head.append(text);
  node.append(head);
  return { node, head };
}

// Clickable records: opens the sub list filtered to that email.
function recordList(entries, open) {
  const box = el('div', 'in-records');
  entries.slice(0, MAX_SHOWN).forEach(({ record, list, dataset }) => {
    box.append(button('in-record', `${record.email || '(no email)'}  ·  ${list.name}${dataset === 'bad' ? ' (Bad Records)' : ''}`,
      () => open(dataset || 'main', list, record.email)));
  });
  if (!entries.length) box.append(el('p', 'panel-hint', 'No records.'));
  if (entries.length > MAX_SHOWN) box.append(el('p', 'panel-hint', `Showing the first ${MAX_SHOWN} of ${entries.length}.`));
  return box;
}

// A row of number cards; pressing one shows its records underneath.
function cards(items, open, redraw) {
  const wrap = el('div');
  const row = el('div', 'in-cards');
  items.forEach((item) => {
    const card = button('in-card', '', () => { openIssue = openIssue === item.key ? '' : item.key; redraw(); });
    card.setAttribute('aria-expanded', String(openIssue === item.key));
    card.append(el('span', 'eyebrow', item.label), el('strong', 'stat-value', String(item.entries.length)), el('span', 'stat-hint', item.hint));
    row.append(card);
  });
  wrap.append(row);
  const chosen = items.find((item) => item.key === openIssue);
  if (chosen) wrap.append(recordList(chosen.entries, open));
  return wrap;
}

function todayPanel(main, bad, open, redraw) {
  const all = [...main.map((entry) => ({ ...entry, dataset: 'main' })), ...bad.map((entry) => ({ ...entry, dataset: 'bad' }))];
  const added = (day) => all.filter(({ record }) => dayOf(record.created_at) === day);
  const moved = (day) => all.filter(({ record, dataset }) => dataset === 'bad' && dayOf(record.moved_to_bad_at) === day);
  const changed = (day) => all.filter(({ record }) => (record.change_history || []).some((change) => dayOf(change.changed_at) === day));
  const item = (key, label, pick) => ({ key, label, entries: pick(dayAgo(0)), hint: `Yesterday: ${pick(dayAgo(1)).length}` });
  const { node } = panel("Today's summary", 'Press a number to see the records.');
  node.append(cards([item('added', 'Added today', added), item('moved', 'Moved to bad today', moved), item('changed', 'Changed today', changed)], open, redraw));
  return node;
}

function ratePanel(mainLists, badLists, open, redraw) {
  const groups = new Map();
  const add = (list, dataset) => {
    const tag = String(list.tag || '').trim() || 'Untagged';
    const key = rateBy === 'tag' ? tag : JSON.stringify([list.name, list.tag]);
    const group = groups.get(key) || { name: rateBy === 'tag' ? tag : `${list.name} · ${tag}`, main: 0, bad: 0, mainList: null, badList: null };
    group[dataset] += ((list.data && list.data.email_list) || []).length;
    group[`${dataset}List`] = list;
    groups.set(key, group);
  };
  mainLists.forEach((list) => add(list, 'main'));
  badLists.forEach((list) => add(list, 'bad'));
  const rows = [...groups.values()].filter((group) => group.main + group.bad > 0)
    .map((group) => ({ ...group, rate: group.bad / (group.main + group.bad) }))
    .sort((a, b) => b.rate - a.rate || b.bad - a.bad);

  const { node, head } = panel('Bad rate', 'Share of each group that is now in Bad Records. Highest first.');
  const switcher = el('div', 'segmented');
  [['list', 'By sub list'], ['tag', 'By tag']].forEach(([key, label]) => {
    switcher.append(button(`button button-quiet${rateBy === key ? ' button-primary' : ''}`, label, () => { rateBy = key; showAllRates = false; redraw(); }));
  });
  head.append(switcher);
  (showAllRates ? rows : rows.slice(0, ROWS)).forEach((group) => {
    const list = group.badList || group.mainList;
    const row = button('in-rate', '', () => open(group.badList ? 'bad' : 'main', list, ''));
    row.disabled = rateBy === 'tag';
    const track = el('span', 'in-track');
    const fill = el('span', 'in-fill');
    fill.style.width = `${group.rate * 100}%`;
    track.append(fill);
    row.append(el('span', 'in-name', group.name), track, el('strong', '', `${Math.round(group.rate * 100)}%`),
      el('span', 'stat-hint', `${group.bad} of ${group.main + group.bad}`));
    node.append(row);
  });
  if (!rows.length) node.append(el('p', 'panel-hint', 'No records yet.'));
  if (rows.length > ROWS) node.append(button('button button-quiet', showAllRates ? 'Show top 10' : `Show all ${rows.length}`, () => { showAllRates = !showAllRates; redraw(); }));
  return node;
}

function attentionPanel(main, open, redraw) {
  const limit = dayAgo(STALE_DAYS);
  const seen = new Map();
  main.forEach(({ record }) => { const key = lower(record.email); if (key) seen.set(key, (seen.get(key) || 0) + 1); });
  const item = (key, label, hint, test) => ({ key, label, hint, entries: main.filter(test) });
  const { node } = panel('Needs attention', 'Records in your lists (not Bad Records). Press a number to see them.');
  node.append(cards([
    item('stale', 'Not edited', `For over ${STALE_DAYS} days`, ({ record }) => {
      const day = dayOf(record.last_time_edited) || dayOf(record.created_at);
      return Boolean(day) && day < limit;
    }),
    item('proxy', 'No proxy', 'Proxy is empty', ({ record }) => !lower(record.proxy)),
    item('backup', 'No backup email', 'Backup email is empty', ({ record }) => !lower(record.backup_email)),
    item('duplicate', 'Duplicates', 'Same email more than once', ({ record }) => seen.get(lower(record.email)) > 1)
  ], open, redraw));
  return node;
}

function render(box, { mainLists, badLists, open }) {
  const redraw = () => render(box, { mainLists, badLists, open });
  const main = records(mainLists);
  box.replaceChildren(
    todayPanel(main, records(badLists), open, redraw),
    attentionPanel(main, open, redraw),
    ratePanel(mainLists, badLists, open, redraw)
  );
}

module.exports = { render };
