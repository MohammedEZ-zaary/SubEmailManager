// Side panel toggle and the tabbed global check tables of Remote Actions.
const SIDE_KEY = 'remoteSideHidden';
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function setSide(hidden) {
  const layout = document.getElementById('raLayout');
  const button = document.getElementById('raSideToggle');
  if (!layout || !button) return;
  layout.classList.toggle('is-side-hidden', hidden);
  button.textContent = hidden ? 'Show actions and templates' : 'Hide actions and templates';
  button.setAttribute('aria-expanded', String(!hidden));
  try { localStorage.setItem(SIDE_KEY, hidden ? '1' : ''); } catch (error) { /* only a convenience */ }
}

function bindSide() {
  const layout = document.getElementById('raLayout');
  if (!layout || document.getElementById('raSideToggle')) return;
  const button = el('button', 'button button-quiet ra-side-toggle');
  button.id = 'raSideToggle';
  button.type = 'button';
  button.addEventListener('click', () => setSide(!layout.classList.contains('is-side-hidden')));
  layout.before(button);
  let hidden = false;
  try { hidden = localStorage.getItem(SIDE_KEY) === '1'; } catch (error) { /* ignore */ }
  setSide(hidden);
}

// Swaps the raw text of one check section for an email / proxy table, with "Show raw" for the full lines.
function tableFor(box, records) {
  const raw = box.querySelector('.ra-raw');
  if (!raw) return;
  const table = el('table', 'ra-table');
  const head = table.createTHead().insertRow();
  ['Email', 'Proxy'].forEach((text) => head.append(el('th', '', text)));
  const body = table.createTBody();
  records.forEach((record) => {
    const row = body.insertRow();
    row.insertCell().textContent = record.email;
    row.insertCell().textContent = record.proxy ? `${record.proxy}:${record.proxy_port}` : '–';
  });
  const wrap = el('div', 'ra-table-wrap ra-results');
  wrap.append(table);
  const toggle = el('button', 'ra-link', 'Show raw');
  toggle.type = 'button';
  raw.hidden = true;
  toggle.addEventListener('click', () => {
    raw.hidden = !raw.hidden;
    wrap.hidden = !raw.hidden;
    toggle.textContent = raw.hidden ? 'Show raw' : 'Show table';
  });
  raw.before(wrap);
  box.append(toggle);
}

// sections: [{ label, data, box }] in the order Bad proxy, Not OK, OK.
function checkTabs(sections) {
  const root = el('div');
  const bar = el('div', 'ra-worker-tabs');
  const search = el('input', 'ra-check-search');
  search.type = 'search';
  search.placeholder = 'Search email or proxy';
  search.setAttribute('aria-label', 'Search email or proxy');
  const filter = () => {
    const query = search.value.trim().toLowerCase();
    root.querySelectorAll('tbody tr').forEach((row) => { row.hidden = !row.textContent.toLowerCase().includes(query); });
  };
  search.addEventListener('input', filter);
  const tabs = sections.map(({ label, data, box }) => {
    tableFor(box, data.records || []);
    const tab = el('button', 'ra-wtab', `${label} ${data.error ? '!' : data.count}`);
    tab.type = 'button';
    bar.append(tab);
    return { tab, box };
  });
  const open = (chosen) => tabs.forEach(({ tab, box }) => {
    box.hidden = box !== chosen;
    tab.setAttribute('aria-selected', String(box === chosen));
  });
  tabs.forEach(({ tab, box }) => tab.addEventListener('click', () => open(box)));
  bar.append(search);
  root.append(bar, ...tabs.map((item) => item.box));
  if (tabs.length) open(tabs[0].box);
  return root;
}

module.exports = { bindSide, setSide, checkTabs };
