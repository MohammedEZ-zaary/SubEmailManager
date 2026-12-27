const { ipcRenderer } = require('electron');
const dataUtils = require('./data-utils');
const remoteServerSettings = require('./remoteServerSettings');
const remoteActions = require('./remoteActions');
const notifications = require('./notifications');
const proxyManager = require('./proxyManager');
const insights = require('./insights');

const actionGroups = [
  { key: 'day_one_actions', label: 'Day one' },
  { key: 'day_two_actions', label: 'Day two' },
  { key: 'day_three_actions', label: 'Day three' }
];
const baseActionGroupCount = actionGroups.length;
const listSearchFields = ['email', 'proxy', 'proxy_port', 'backup_email'];
const emailFieldLabels = {
  id: 'Record ID',
  tag: 'Tag',
  email: 'Email',
  password: 'Password',
  proxy: 'Proxy IP',
  proxy_port: 'Proxy port',
  backup_email: 'Backup email',
  authontication_code: 'Authentication code',
  backup_code: 'Backup code',
  the_last_update_key: 'Last update key',
  comments: 'Comments',
  created_at: 'Created at',
  last_time_edited: 'Last edited'
};
const emailDetailFields = [
  'id',
  'tag',
  'email',
  'password',
  'proxy',
  'proxy_port',
  'backup_email',
  'authontication_code',
  'backup_code',
  'the_last_update_key',
  'created_at',
  'last_time_edited',
  'comments'
];
const defaultActions = {
  day_one_actions: [
    'Change Language',
    'Notifications',
    'Change Profile Photo',
    'Subscribe to Newsletter',
    'Open Youtube v2'
  ],
  day_two_actions: [
    'Disable Forwarding',
    'Delete Filters',
    'Open Switch Advanced Tool Bar',
    'Send messages Between Emails',
    'Confirm 3 Newsletters',
    'Send 10 Newsletters to spam + Delete',
    'Delete 10 Newsletters from Inbox',
    'Open Youtube v2'
  ],
  day_three_actions: [
    'Change Password',
    'Regenerate Authentication Code',
    'Disable Backup code',
    'Send 10 Newsletters to spam + Delete',
    'Google By Search',
    'Sign Up with Google account'
  ]
};

let appData = {
  appearance: {
    mode: 'light',
    accent: '#4169e1'
  },
  actions: {
    day_one_actions: [],
    day_two_actions: [],
    day_three_actions: []
  },
  all_sub_lists: [],
  workflow_drafts: [],
  custom_action_groups: []
};
let mainData = appData;
let badData = createEmptyData();
let datasetKey = 'main';
const lastSelectedList = { main: null, bad: null };
let badPersistenceReady = false;
let saveMainFirst = false;
const badViewAccent = '#d4472f';
let selectedListId = null;
let activeSection = 'main';
let editingEmailId = null;
let draggedAssignedAction = null;
let emailView = 'excel';
let showSecrets = false;
// Record filters / selection (Main records table)
const changedFilter = new Set(); // 'password', 'proxy', ... or 'never'
const selectedRecordIds = new Set();
let listPickMode = false; // sidebar checkboxes are hidden until this is switched on
const selectedExportListIds = new Set(); // sub lists ticked in the sidebar; Export then covers all of them
let lastCheckedId = null;
let showActiveOnly = false;
const changedFilterOptions = [
  ['password', 'Password changed'],
  ['proxy', 'Proxy changed'],
  ['proxy_port', 'Proxy port changed'],
  ['backup_email', 'Backup email changed'],
  ['authontication_code', 'Authentication code changed'],
  ['backup_code', 'Backup code changed']
];
let statusTimer = null;
const secretFields = new Set(['password', 'authontication_code', 'backup_code']);
const recordFilterFields = ['email', 'proxy', 'proxy_port', 'backup_email', 'the_last_update_key', 'comments'];
const expandedListTags = new Set();
let persistenceReady = false;
let autosaveTimer = null;

function createEmptyData() {
  return {
    actions: { day_one_actions: [], day_two_actions: [], day_three_actions: [] },
    all_sub_lists: [],
    workflow_drafts: [],
    custom_action_groups: [],
    action_library_initialized: false,
    appearance: { mode: 'light', accent: '#4169e1' }
  };
}

const byId = (id) => document.getElementById(id);
const makeId = () => {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `email-${Date.now()}-${Math.random().toString(16).slice(2)}`;
};
const now = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
};

function setStatus(message, isError) {
  const status = byId('statusMessage');
  status.textContent = message;
  status.classList.toggle('error', Boolean(isError));
  // Every message is also kept in the notification center (the bell), so it can be read again later.
  if (message) notifications.add({ level: isError ? 'error' : 'info', message });
  clearTimeout(statusTimer);
  if (message) statusTimer = setTimeout(() => { status.textContent = ''; }, isError ? 9000 : 4500);
}
byId('statusMessage').addEventListener('click', () => setStatus(''));

// Remote workers (Settings) and Remote Actions. Their code lives in remoteServerSettings.js and remoteActions.js;
// the page markup is remoteAction.html. The functions below are only called later, once the app has loaded.
remoteServerSettings.init({ setStatus, confirm: (options) => askConfirm(options) });
remoteActions.init({
  container: byId('remoteView'),
  getLists: () => mainData.all_sub_lists.map((list) => ({ id: list.id, name: list.name, tag: list.tag, emails: emailsFor(list) })),
  setStatus,
  confirm: (options) => askConfirm(options),
  // The queue writes done marks on the email records, so the app redraws and saves.
  dataChanged: () => render(),
  // Every global check also feeds the proxy health of the Proxies page.
  onGlobalCheck: (entry) => { proxyManager.recordCheck(entry).catch(() => {}); }
});
// Proxies page (proxyManager.js). The emails are edited in place by a replacement, so the app redraws and saves.
proxyManager.init({
  container: byId('proxyView'),
  getLists: () => mainData.all_sub_lists.map((list) => ({ id: list.id, name: list.name, tag: list.tag, emails: emailsFor(list) })),
  setStatus,
  confirm: (options) => askConfirm(options),
  dataChanged: () => render()
});
// The bell in the top bar. "Open" on a notification takes the user to the section it belongs to.
notifications.init({
  button: byId('notifBtn'),
  badge: byId('notifBadge'),
  onOpenLink: (link) => {
    const nav = document.querySelector(`[data-app-section="${link}"]`);
    if (nav) nav.click();
  }
});

function currentList() {
  return appData.all_sub_lists.find((list) => list.id === selectedListId) || null;
}

function emailsFor(list) {
  if (!list.data || typeof list.data !== 'object') list.data = {};
  if (!Array.isArray(list.data.email_list)) list.data.email_list = [];
  return list.data.email_list;
}

function normalizeAssignedActions(actions, library) {
  return actions.map((item) => {
    const action = item && typeof item === 'object'
      ? String(item.action || '').trim()
      : String(item || '').trim();
    if (!action) return null;

    const explicitGroup = item && typeof item === 'object' && actionGroups.some(({ key }) => key === item.group)
      ? item.group
      : '';
    const inferredGroup = actionGroups.find(({ key }) => library[key].some((entry) => entry.action === action));
    return { group: explicitGroup || (inferredGroup && inferredGroup.key) || 'other', action };
  }).filter(Boolean);
}

// Extra action lists the user created in Settings (besides Day one / two / three) live in data.json under
// "custom_action_groups"; they are added to the shared actionGroups array so every screen picks them up.
function normalizeCustomActionGroups(raw) {
  const seen = new Set(actionGroups.slice(0, baseActionGroupCount).map((group) => group.key));
  return (Array.isArray(raw) ? raw : [])
    .map((item) => (item && typeof item === 'object' ? { key: String(item.key || ''), label: String(item.label || '').trim() } : null))
    .filter((item) => item && /^custom_[a-z0-9_]+$/.test(item.key) && item.label && !seen.has(item.key) && seen.add(item.key));
}

function syncActionGroups(custom) {
  actionGroups.length = baseActionGroupCount;
  custom.forEach((group) => actionGroups.push({ key: group.key, label: group.label }));
}

function normalizeData(data, options = {}) {
  if (!data || typeof data !== 'object' || !data.actions || typeof data.actions !== 'object' || !Array.isArray(data.all_sub_lists)) {
    throw new Error('This JSON must contain an actions object and an all_sub_lists array.');
  }
  // Bad Records reuse the action lists of the main data, so only the main data may change them.
  if (!options.keepActionGroups) syncActionGroups(normalizeCustomActionGroups(data.custom_action_groups));

  const normalizedActions = { ...data.actions };
  actionGroups.forEach(({ key }) => {
    if (!Array.isArray(normalizedActions[key])) normalizedActions[key] = [];
    normalizedActions[key] = normalizedActions[key].map((item, index) => {
      if (!item || typeof item !== 'object') throw new Error(`Every ${key} entry must be an action object.`);
      return {
        ...item,
        index: index + 1,
        action: String(item.action || '')
      };
    }).filter((item) => item.action.trim());
  });

  const lists = data.all_sub_lists.map((list) => {
    if (!list || typeof list !== 'object') throw new Error('Each subscription list must be a JSON object.');
    if (list.data && Array.isArray(list.data.email_list) && list.data.email_list.some((email) => !email || typeof email !== 'object')) {
      throw new Error('Each email_list entry must be a JSON object.');
    }
    const normalized = {
      ...list,
      id: list.id || makeId(),
      name: String(list.name || 'Untitled list'),
      tag: String(list.tag || ''),
      comments: String(list.comments || ''),
      active: Boolean(list.active),
      the_last_update_name: String(list.the_last_update_name || ''),
      created_date: list.created_date || now(),
      last_edit_date: list.last_edit_date || now(),
      read_data: String(list.read_data || ''),
      row_data: String(list.row_data || ''),
      excel_file_path: String(list.excel_file_path || ''),
      actions: normalizeAssignedActions(Array.isArray(list.actions) ? list.actions : [], normalizedActions),
      data: list.data && typeof list.data === 'object' ? { ...list.data } : { email_list: [] }
    };
    normalized.data.email_list = Array.isArray(normalized.data.email_list)
      ? normalized.data.email_list.map((email) => ({
        ...email,
        id: email.id || makeId(),
        tag: String(email.tag || normalized.tag),
        email: String(email.email || ''),
        password: String(email.password || ''),
        proxy: String(email.proxy || ''),
        proxy_port: dataUtils.normalizeProxyPort(email.proxy_port),
        backup_email: dataUtils.normalizeBackupEmail(email.backup_email),
        authontication_code: dataUtils.normalizeAuthCode(email.authontication_code),
        backup_code: String(email.backup_code || ''),
        the_last_update_key: String(email.the_last_update_key || ''),
        last_time_edited: email.last_time_edited || normalized.last_edit_date,
        created_at: String(email.created_at || ''),
        change_history: dataUtils.normalizeEmailChangeHistory(email.change_history),
        comments: String(email.comments || '')
      }))
      : [];
    return normalized;
  });

  const ids = new Set();
  lists.forEach((list) => {
    if (ids.has(list.id)) list.id = makeId();
    ids.add(list.id);
  });
  return {
    ...data,
    appearance: normalizeAppearance(data.appearance),
    actions: normalizedActions,
    all_sub_lists: lists,
    workflow_drafts: normalizeWorkflowDrafts(data.workflow_drafts),
    custom_action_groups: actionGroups.slice(baseActionGroupCount).map(({ key, label }) => ({ key, label }))
  };
}

function normalizeAppearance(appearance) {
  const value = appearance && typeof appearance === 'object' ? appearance : {};
  const mode = value.mode === 'dark' ? 'dark' : 'light';
  const accent = /^#[0-9a-f]{6}$/i.test(String(value.accent || '')) ? value.accent : '#4169e1';
  return { mode, accent };
}

function darkenHexColor(hex, amount) {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = Math.max(0, (value >> 16) - amount);
  const green = Math.max(0, ((value >> 8) & 255) - amount);
  const blue = Math.max(0, (value & 255) - amount);
  return `#${[red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

function applyAppearance() {
  mainData.appearance = normalizeAppearance(mainData.appearance);
  const root = document.documentElement;
  root.dataset.theme = mainData.appearance.mode;
  root.style.setProperty('--blue', mainData.appearance.accent);
  root.style.setProperty('--blue-dark', darkenHexColor(mainData.appearance.accent, 24));
  byId('themeMode').value = mainData.appearance.mode;
  byId('themeAccent').value = mainData.appearance.accent;
}

function initializeActionLibrary() {
  if (appData.action_library_initialized) return false;
  const hasActions = actionGroups.some(({ key }) => appData.actions[key].length > 0);
  if (!hasActions) {
    actionGroups.forEach(({ key }) => {
      appData.actions[key] = defaultActions[key].map((action, index) => ({ index: index + 1, action }));
    });
  }
  appData.action_library_initialized = true;
  return !hasActions;
}

function updateListMetadata(list) {
  list.last_edit_date = now();
  list.row_data = emailsFor(list).map((email) => [
    email.email,
    email.password,
    email.proxy,
    email.proxy_port,
    email.backup_email,
    email.authontication_code,
    email.backup_code
  ].join(';')).join('\n');
  if (list.row_data) list.row_data += '\n';
}

function exportData(data = appData) {
  return {
    ...data,
    all_sub_lists: data.all_sub_lists.map(({ id, ...list }) => list)
  };
}

// data/badRecords.json: same structure as data.json; actions and appearance mirror Main.
function exportBadData() {
  return {
    actions: JSON.parse(JSON.stringify(mainData.actions)),
    all_sub_lists: badData.all_sub_lists.map(({ id, ...list }) => list),
    action_library_initialized: Boolean(mainData.action_library_initialized),
    appearance: { ...mainData.appearance },
    trend_events: Array.isArray(badData.trend_events) ? badData.trend_events : []
  };
}

// Bad Records reuses the whole Main UI by pointing appData at the other dataset.
function syncDataset() {
  const wanted = activeSection === 'bad' ? 'bad' : 'main';
  if (wanted === datasetKey) return;
  lastSelectedList[datasetKey] = selectedListId;
  datasetKey = wanted;
  if (wanted === 'bad') badData.actions = JSON.parse(JSON.stringify(mainData.actions));
  appData = wanted === 'bad' ? badData : mainData;
  selectedListId = lastSelectedList[wanted];
  if (!appData.all_sub_lists.some((list) => list.id === selectedListId)) {
    selectedListId = appData.all_sub_lists.length ? appData.all_sub_lists[0].id : null;
  }
  const selected = currentList();
  if (selected) expandedListTags.add(selected.tag.trim() || 'Untagged');
  editingEmailId = null;
  byId('recordFilter').value = '';
  changedFilter.clear();
  byId('badDatePreset').value = '';
  byId('badDateFrom').value = '';
  byId('badDateTo').value = '';
  selectedRecordIds.clear();
  ['newListPanel', 'emailForm', 'updateRecordsForm', 'assignProxiesForm', 'removeRecordsForm', 'moveEmailForm', 'bulkEditForm', 'emailHistoryPanel'].forEach((id) => { byId(id).hidden = true; });
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function findBadList(source) {
  return badData.all_sub_lists.find((list) => list.name === source.name && list.tag === source.tag) || null;
}

function makeBadListFrom(source) {
  return {
    name: source.name,
    tag: source.tag,
    comments: source.comments,
    the_last_update_name: source.the_last_update_name,
    created_date: source.created_date,
    last_edit_date: now(),
    read_data: source.read_data,
    row_data: '',
    excel_file_path: source.excel_file_path,
    actions: cloneJson(source.actions || []),
    data: { email_list: [] },
    id: makeId()
  };
}

function applyViewAccent() {
  const bad = activeSection === 'bad';
  const accent = bad ? badViewAccent : mainData.appearance.accent;
  const root = document.documentElement;
  root.dataset.view = bad ? 'bad' : 'main';
  root.style.setProperty('--blue', accent);
  root.style.setProperty('--blue-dark', darkenHexColor(accent, 24));
}

// Copies records into the list with the same name + tag in `data`, creating it if needed.
function copyRecordsInto(data, source, records) {
  let target = data.all_sub_lists.find((list) => list.name === source.name && list.tag === source.tag);
  if (!target) {
    target = makeBadListFrom(source);
    data.all_sub_lists.push(target);
  }
  const existing = emailsFor(target);
  records.forEach((record) => {
    const copy = cloneJson(record);
    delete copy.moved_to_bad_at;
    const at = existing.findIndex((item) => item.id === copy.id);
    if (at >= 0) existing[at] = copy;
    else existing.push(copy);
  });
  updateListMetadata(target);
  return target;
}

function restoreRecord(id) {
  const list = currentList();
  if (!list) return;
  const email = emailsFor(list).find((record) => record.id === id);
  if (!email) return;
  logTrendExit('restored', [email], list);
  saveMainFirst = true;
  const target = copyRecordsInto(mainData, list, [email]);
  list.data.email_list = emailsFor(list).filter((record) => record.id !== id);
  if (list.data.email_list.length === 0) {
    appData.all_sub_lists = appData.all_sub_lists.filter((item) => item.id !== list.id);
    selectedListId = appData.all_sub_lists.length ? appData.all_sub_lists[0].id : null;
  } else {
    updateListMetadata(list);
  }
  lastSelectedList.main = target.id;
  expandedListTags.add(target.tag.trim() || 'Untagged');
  resetEmailForm();
  render();
  setStatus(`Restored ${email.email} to "${target.name}" in Main.`);
}

function restoreList() {
  const list = currentList();
  if (!list) return;
  const count = emailsFor(list).length;
  logTrendExit('restored', emailsFor(list), list);
  saveMainFirst = true;
  const target = copyRecordsInto(mainData, list, emailsFor(list));
  appData.all_sub_lists = appData.all_sub_lists.filter((item) => item.id !== list.id);
  selectedListId = appData.all_sub_lists.length ? appData.all_sub_lists[0].id : null;
  lastSelectedList.main = target.id;
  expandedListTags.add(target.tag.trim() || 'Untagged');
  resetEmailForm();
  render();
  setStatus(`Restored "${target.name}" (${count} record${count === 1 ? '' : 's'}) to Main.`);
}

// Copies records into the matching bad list (same name + tag), creating it if needed.
function moveRecordsToBad(source, records) {
  saveMainFirst = false;
  let target = findBadList(source);
  if (!target) {
    target = makeBadListFrom(source);
    badData.all_sub_lists.push(target);
  }
  const existing = emailsFor(target);
  const movedAt = now();
  records.forEach((record) => {
    const copy = cloneJson(record);
    copy.moved_to_bad_at = movedAt;
    const at = existing.findIndex((item) => item.id === copy.id);
    if (at >= 0) existing[at] = copy;
    else existing.push(copy);
  });
  updateListMetadata(target);
}

function render() {
  syncDataset();
  applyViewAccent();
  renderStats();
  renderListNav();
  renderActionGroups();
  scheduleAutosave();
  document.querySelectorAll('[data-app-section]').forEach((button) => {
    const active = button.dataset.appSection === activeSection;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const badView = activeSection === 'bad';
  byId('mainView').hidden = activeSection !== 'main' && !badView;
  byId('badBanner').hidden = !badView;
  byId('addEmailBtn').hidden = badView;
  byId('bulkEditMenu').hidden = badView;
  byId('assignedActionsPanel').hidden = badView;
  byId('restoreListBtn').hidden = !badView;
  byId('addListBtn').hidden = badView;
  byId('welcomeActions').hidden = badView;
  byId('listsLabel').textContent = badView ? 'Bad record lists' : 'Subscription lists';
  byId('welcomeTitle').textContent = badView ? 'No bad records yet' : 'No subscription lists yet';
  byId('welcomeText').textContent = badView
    ? 'Email records and lists you delete from Main will be kept here.'
    : 'Add a list to start recording email details and tracking the actions you need to complete.';
  byId('loadBtn').disabled = badView;
  byId('loadBtn').title = badView ? 'Import is only available in Main' : 'Open a JSON file and replace the current data';
  const badCount = badData.all_sub_lists.reduce((count, item) => count + emailsFor(item).length, 0);
  byId('badCountBadge').hidden = badCount === 0;
  byId('badCountBadge').textContent = String(badCount);
  byId('insightsView').hidden = activeSection !== 'insights';
  byId('settingsView').hidden = activeSection !== 'settings';
  byId('workflowView').hidden = activeSection !== 'workflow';
  byId('remoteView').hidden = activeSection !== 'remote';
  byId('proxyView').hidden = activeSection !== 'proxies';

  const list = currentList();
  byId('welcomePanel').hidden = appData.all_sub_lists.length > 0;
  byId('listWorkspace').hidden = !list;
  if (activeSection === 'remote') {
    byId('pageTitle').textContent = 'Remote Actions';
    byId('pageSubtitle').textContent = 'Run actions on your remote workers.';
    remoteActions.show();
    return;
  }
  if (activeSection === 'proxies') {
    byId('pageTitle').textContent = 'Proxies';
    byId('pageSubtitle').textContent = 'See which proxies your emails use, which ones fail, and replace them.';
    proxyManager.show();
    return;
  }
  if (activeSection === 'workflow') {
    byId('pageTitle').textContent = 'WorkFlow';
    byId('pageSubtitle').textContent = 'Plan which sub lists to work on, move them through the day and log what you did.';
    renderWorkflow();
    return;
  }
  if (activeSection === 'insights') {
    byId('pageTitle').textContent = 'Insights';
    byId('pageSubtitle').textContent = 'Summary of your subscription lists.';
    insights.render(byId('insightsExtra'), { mainLists: mainData.all_sub_lists, badLists: badData.all_sub_lists, open: openFromInsights });
    renderInsightsChart();
    return;
  }
  if (activeSection === 'settings') {
    byId('pageTitle').textContent = 'Settings';
    byId('pageSubtitle').textContent = 'Manage your general application settings.';
    return;
  }
  if (!list) {
    byId('pageTitle').textContent = badView ? 'Bad Records' : 'Email subscriptions';
    byId('pageSubtitle').textContent = badView ? 'Deleted email records and lists, kept for reference.' : 'Create and manage your subscription lists.';
    return;
  }

  byId('pageTitle').textContent = list.name;
  byId('pageSubtitle').textContent = `${list.tag ? `${list.tag} · ` : ''}${emailsFor(list).length} email records${list.active && datasetKey !== 'bad' ? ' · Active' : ''}`;
  byId('listName').value = list.name;
  byId('listTag').value = list.tag;
  byId('listComments').value = list.comments;
  byId('lastUpdateName').value = list.the_last_update_name;
  byId('listDetailsHint').textContent = `Edited ${list.last_edit_date}`;
  renderEmailTable(list);
  renderAssignedActions(list);
}

function setSaveState(text, isError) {
  const el = byId('saveState');
  el.textContent = text;
  el.classList.toggle('error', Boolean(isError));
}

function scheduleAutosave() {
  if (!persistenceReady) return;
  setSaveState('Saving…');
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    try {
      const saveBad = () => (badPersistenceReady ? ipcRenderer.invoke('bad:save-local', JSON.stringify(exportBadData())) : null);
      const saveMain = () => ipcRenderer.invoke('data:save-local', JSON.stringify(exportData(mainData)));
      // Whichever file receives the moved data is written first, so nothing is lost if a save fails.
      if (saveMainFirst) { await saveMain(); await saveBad(); } else { await saveBad(); await saveMain(); }
      setSaveState(`Saved ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    } catch (error) {
      setSaveState('Not saved', true);
      setStatus(`Could not save local data: ${error.message}`, true);
    }
  }, 350);
}

// Opens a sub list (Main or Bad Records) from Insights, filtered to one email when given.
function openFromInsights(section, list, email) {
  activeSection = section;
  render(); // switches the dataset, which resets the filters
  selectedListId = list.id;
  expandedListTags.add(list.tag.trim() || 'Untagged');
  selectedRecordIds.clear();
  changedFilter.clear();
  byId('recordFilter').value = email || '';
  render();
}

function renderStats() {
  byId('listStat').textContent = String(appData.all_sub_lists.length);
  byId('emailStat').textContent = String(appData.all_sub_lists.reduce((count, list) => count + emailsFor(list).length, 0));
  byId('actionStat').textContent = String(actionGroups.reduce((count, group) => count + appData.actions[group.key].length, 0));
  const badRecords = badData.all_sub_lists.reduce((count, list) => count + emailsFor(list).length, 0);
  const badLists = badData.all_sub_lists.length;
  byId('badStat').textContent = String(badRecords);
  byId('badStatHint').textContent = badLists === 0 ? 'Deleted from Main' : `In ${badLists} deleted list${badLists === 1 ? '' : 's'}`;
}

function selectList(list, tag) {
  if (activeSection !== 'bad') activeSection = 'main';
  byId('newListPanel').hidden = true;
  selectedListId = list.id;
  expandedListTags.add(tag);
  byId('recordFilter').value = '';
  changedFilter.clear();
  selectedRecordIds.clear();
  lastCheckedId = null;
  editingEmailId = null;
  byId('emailForm').hidden = true;
  render();
}

function appendHighlightedText(container, value, searchTerm) {
  const text = String(value || '');
  if (!searchTerm) {
    container.textContent = text;
    return;
  }
  const lowerText = text.toLowerCase();
  const lowerSearchTerm = searchTerm.toLowerCase();
  let start = 0;
  let matchIndex = lowerText.indexOf(lowerSearchTerm, start);
  while (matchIndex !== -1) {
    if (matchIndex > start) container.appendChild(document.createTextNode(text.slice(start, matchIndex)));
    const highlight = document.createElement('mark');
    highlight.className = 'search-highlight';
    highlight.textContent = text.slice(matchIndex, matchIndex + searchTerm.length);
    container.appendChild(highlight);
    start = matchIndex + searchTerm.length;
    matchIndex = lowerText.indexOf(lowerSearchTerm, start);
  }
  container.appendChild(document.createTextNode(text.slice(start)));
}

function appendRecordSearchResults(container, list, tag, searchTerm) {
  if (!searchTerm) return;
  emailsFor(list).forEach((email) => {
    const matches = listSearchFields.filter((field) => String(email[field] || '').toLowerCase().includes(searchTerm));
    if (matches.length === 0) return;

    const result = document.createElement('button');
    result.type = 'button';
    result.className = 'list-nav-search-result';
    result.setAttribute('aria-label', `Open ${list.name}, matching record ${email.email}`);
    const emailLine = document.createElement('span');
    emailLine.className = 'list-nav-result-email';
    appendHighlightedText(emailLine, email.email, searchTerm);
    result.appendChild(emailLine);
    matches.filter((field) => field !== 'email').forEach((field) => {
      const fieldLine = document.createElement('span');
      fieldLine.className = 'list-nav-result-field';
      const fieldLabels = { proxy: 'Proxy', proxy_port: 'Proxy port', backup_email: 'Backup email' };
      fieldLine.appendChild(document.createTextNode(`${fieldLabels[field]}: `));
      appendHighlightedText(fieldLine, email[field], searchTerm);
      result.appendChild(fieldLine);
    });
    result.addEventListener('click', () => selectList(list, tag));
    container.appendChild(result);
  });
}

function pickedExportLists() {
  return appData.all_sub_lists.filter((list) => selectedExportListIds.has(list.id));
}

function renderListExportBar() {
  const picked = pickedExportLists();
  const total = picked.reduce((sum, list) => sum + emailsFor(list).length, 0);
  byId('pickListsBtn').setAttribute('aria-pressed', String(listPickMode));
  byId('pickListsLabel').textContent = listPickMode ? 'Done' : 'Select';
  byId('listExportBar').hidden = picked.length === 0;
  byId('listExportCount').textContent = `${picked.length} list${picked.length === 1 ? '' : 's'} selected for export (${total} record${total === 1 ? '' : 's'})`;
}

function renderListNav() {
  const nav = byId('listNav');
  nav.replaceChildren();
  renderListExportBar();
  byId('listsCount').textContent = String(appData.all_sub_lists.length);
  const searchTerm = byId('listSearch').value.trim().toLowerCase();
  const groups = new Map();
  const dateRange = badDateRange();
  appData.all_sub_lists.forEach((list) => {
    if (dateRange && !emailsFor(list).some((record) => inBadDateRange(record, list, dateRange))) return;
    if (searchTerm) {
      const listMatches = [list.name, list.tag].some((value) => String(value || '').toLowerCase().includes(searchTerm));
      const recordMatches = emailsFor(list).some((email) => listSearchFields.some((field) => String(email[field] || '').toLowerCase().includes(searchTerm)));
      if (!listMatches && !recordMatches) return;
    }
    if (showActiveOnly && datasetKey !== 'bad' && !list.active) return;
    const label = list.tag.trim() || 'Untagged';
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(list);
  });
  if (groups.size === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-nav-empty';
    empty.textContent = dateRange ? 'No bad records on these dates.' : searchTerm ? 'No matching lists or records.' : (showActiveOnly && datasetKey !== 'bad' ? 'No active sub lists. Press the star next to a list to mark it active.' : 'No subscription lists yet.');
    nav.appendChild(empty);
    return;
  }
  groups.forEach((lists, label) => {
    const group = document.createElement('div');
    group.className = 'list-nav-group';
    const expanded = Boolean(searchTerm || dateRange) || expandedListTags.has(label);
    const heading = document.createElement('button');
    heading.type = 'button';
    heading.className = 'list-nav-group-toggle';
    heading.setAttribute('aria-expanded', String(expanded));
    heading.disabled = Boolean(searchTerm || dateRange);
    const tagName = document.createElement('span');
    tagName.className = 'list-nav-group-label';
    appendHighlightedText(tagName, label, searchTerm);
    const count = document.createElement('span');
    count.className = 'list-count';
    count.textContent = String(lists.length);
    const caret = document.createElement('span');
    caret.className = 'list-nav-caret';
    caret.textContent = '›';
    heading.append(tagName, count, caret);
    heading.addEventListener('click', () => {
      if (expandedListTags.has(label)) expandedListTags.delete(label);
      else expandedListTags.add(label);
      renderListNav();
    });
    group.appendChild(heading);
    if (expanded) lists.forEach((list) => {
      const row = document.createElement('div');
      row.className = 'list-nav-row';
      const pick = document.createElement('input');
      pick.hidden = !listPickMode;
      pick.type = 'checkbox';
      pick.className = 'list-pick';
      pick.checked = selectedExportListIds.has(list.id);
      pick.title = 'Tick to include this list in Export';
      pick.setAttribute('aria-label', `Select ${list.name} for export`);
      pick.addEventListener('change', () => {
        if (pick.checked) selectedExportListIds.add(list.id);
        else selectedExportListIds.delete(list.id);
        render();
      });
      if (listPickMode) row.appendChild(pick);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `list-nav-item${list.id === selectedListId ? ' active' : ''}`;
      const name = document.createElement('span');
      name.className = 'list-name';
      appendHighlightedText(name, list.name, searchTerm);
      const count = document.createElement('span');
      count.className = 'list-count';
      count.textContent = String(emailsFor(list).length);
      button.append(name, count);
      button.addEventListener('click', (event) => {
        if (event.ctrlKey || event.metaKey) {
          // Ctrl/Cmd+click: switch selecting on and tick or untick this list without opening it.
          listPickMode = true;
          if (selectedExportListIds.has(list.id)) selectedExportListIds.delete(list.id);
          else selectedExportListIds.add(list.id);
          render();
          return;
        }
        selectList(list, label);
      });
      row.appendChild(button);
      if (datasetKey !== 'bad') {
        const star = document.createElement('button');
        star.type = 'button';
        star.className = `list-star${list.active ? ' is-active' : ''}`;
        star.textContent = list.active ? '★' : '☆';
        star.setAttribute('aria-pressed', String(Boolean(list.active)));
        star.title = list.active ? 'Active - click to mark as not active' : 'Not active - click to mark as active';
        star.setAttribute('aria-label', `${list.active ? 'Deactivate' : 'Activate'} ${list.name}`);
        star.addEventListener('click', () => {
          list.active = !list.active;
          render();
          setStatus(`"${list.name}" is now ${list.active ? 'active' : 'not active'}.`);
        });
        row.appendChild(star);
      }
      group.appendChild(row);
      appendRecordSearchResults(group, list, label, searchTerm);
    });
    nav.appendChild(group);
  });
}

function renderEmailTable(list) {
  const container = byId('emailTable');
  container.replaceChildren();
  byId('emailHistoryPanel').hidden = true;
  hidePeek();
  const emails = emailsFor(list);
  const searchTerm = byId('listSearch').value.trim().toLowerCase();
  const visibleEmails = visibleRecords(list);
  const selectable = datasetKey !== 'bad';
  // A hidden record can never stay selected, so bulk actions only touch what is on screen.
  const visibleIds = new Set(visibleEmails.map((email) => email.id));
  [...selectedRecordIds].forEach((id) => { if (!visibleIds.has(id)) selectedRecordIds.delete(id); });
  byId('recordCount').textContent = filtersActive()
    ? `${visibleEmails.length} of ${emails.length}`
    : `${emails.length} record${emails.length === 1 ? '' : 's'}`;
  const dateRange = badDateRange();
  if (dateRange) {
    const total = appData.all_sub_lists.reduce((sum, item) => sum + emailsFor(item).filter((record) => inBadDateRange(record, item, dateRange)).length, 0);
    byId('recordCount').textContent += ` · ${total} on these dates in all lists`;
  }
  const preset = byId('badDatePreset').value;
  byId('badDateFilter').hidden = datasetKey !== 'bad';
  byId('badDateFrom').hidden = preset !== 'day' && preset !== 'range';
  byId('badDateTo').hidden = preset !== 'range';
  renderLoadMails();
  byId('toggleSecretsBtn').textContent = showSecrets ? 'Hide secrets' : 'Show secrets';
  byId('toggleSecretsBtn').setAttribute('aria-pressed', String(showSecrets));
  const rawDataView = byId('rawDataView');
  rawDataView.value = dataUtils.formatEmailData(visibleEmails, ';');
  rawDataView.hidden = emailView !== 'raw';
  container.hidden = emailView !== 'excel';
  byId('emailDetailView').hidden = emailView !== 'detail';
  byId('excelViewBtn').classList.toggle('button-primary', emailView === 'excel');
  byId('rawViewBtn').classList.toggle('button-primary', emailView === 'raw');
  byId('detailViewBtn').classList.toggle('button-primary', emailView === 'detail');
  const exported = exportRecords(list);
  const exportNote = exported.kind === 'all' ? ''
    : exported.kind === 'lists' ? ` (${exported.records.length} from ${exported.lists.length} list${exported.lists.length === 1 ? '' : 's'})`
    : ` (${exported.records.length} ${exported.kind})`;
  [['copyExcelBtn', 'Copy for Excel'], ['copyRawBtn', 'Copy as raw text'], ['exportExcelBtn', 'Download .xlsx file']].forEach(([id, text]) => {
    byId(id).textContent = text + exportNote;
    byId(id).disabled = exported.records.length === 0;
  });
  renderChangedFilterMenu(emails);
  renderSelectionBar();
  byId('updateRecordsBtn').disabled = emails.length === 0;
  byId('assignProxiesBtn').disabled = emails.length === 0;
  if (emailView === 'raw') return;
  if (emailView === 'detail') {
    renderEmailDetailView(list, searchTerm);
    return;
  }
  if (emails.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No email records in this list yet.';
    container.appendChild(empty);
    return;
  }

  if (visibleEmails.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No records match the current filters.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headerRow = document.createElement('tr');
  const columns = dataUtils.getEmailColumns(emails);
  if (selectable) {
    const th = document.createElement('th');
    th.className = 'select-cell';
    const all = document.createElement('input');
    all.type = 'checkbox';
    all.setAttribute('aria-label', 'Select all shown records');
    const selectedShown = visibleEmails.filter((email) => selectedRecordIds.has(email.id)).length;
    all.checked = selectedShown > 0 && selectedShown === visibleEmails.length;
    all.indeterminate = selectedShown > 0 && selectedShown < visibleEmails.length;
    all.addEventListener('click', () => {
      visibleEmails.forEach((email) => { if (all.checked) selectedRecordIds.add(email.id); else selectedRecordIds.delete(email.id); });
      renderEmailTable(list);
    });
    th.appendChild(all);
    headerRow.appendChild(th);
  }
  [...columns.map(([, label]) => label), 'Actions'].forEach((label) => {
    const th = document.createElement('th');
    th.textContent = label;
    headerRow.appendChild(th);
  });
  head.appendChild(headerRow);
  table.appendChild(head);

  const body = document.createElement('tbody');
  visibleEmails.forEach((email) => {
    const row = document.createElement('tr');
    if (Array.isArray(email.change_history) && email.change_history.length > 0) {
      row.classList.add('email-record-changed');
    }
    if (selectedRecordIds.has(email.id)) row.classList.add('row-selected');
    if (selectable) {
      const selectCell = document.createElement('td');
      selectCell.className = 'select-cell';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selectedRecordIds.has(email.id);
      box.setAttribute('aria-label', `Select ${email.email}`);
      box.addEventListener('click', (event) => {
        const checked = box.checked;
        if (event.shiftKey && lastCheckedId) {
          const ids = visibleEmails.map((item) => item.id);
          const from = ids.indexOf(lastCheckedId);
          const to = ids.indexOf(email.id);
          if (from >= 0 && to >= 0) {
            ids.slice(Math.min(from, to), Math.max(from, to) + 1).forEach((id) => { if (checked) selectedRecordIds.add(id); else selectedRecordIds.delete(id); });
          }
        } else if (checked) selectedRecordIds.add(email.id);
        else selectedRecordIds.delete(email.id);
        lastCheckedId = email.id;
        renderEmailTable(list);
      });
      selectCell.appendChild(box);
      row.appendChild(selectCell);
    }
    columns.forEach(([key, label], index) => {
      const cell = document.createElement('td');
      const rawValue = String(email[key] || '');
      if (index === 0) cell.className = 'email-cell';
      if (secretFields.has(key) && rawValue && !showSecrets) {
        cell.textContent = '••••••••';
        cell.classList.add('cell-secret');
      } else if (searchTerm && listSearchFields.includes(key)) {
        appendHighlightedText(cell, rawValue || '—', searchTerm);
      } else {
        cell.textContent = rawValue || '—';
      }
      if (rawValue) {
        cell.classList.add('cell-copy');
        if (index > 0) cell.title = `Click to copy ${String(label).toLowerCase()}`;
        cell.addEventListener('click', () => copyCell(rawValue, String(label)));
      }
      if (index === 0) attachPeek(cell, email);
      row.appendChild(cell);
    });
    const actions = document.createElement('td');
    const actionWrap = document.createElement('div');
    actionWrap.className = 'row-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'button button-quiet icon-btn';
    edit.textContent = '✎';
    edit.title = 'Edit record';
    edit.setAttribute('aria-label', `Edit ${email.email}`);
    edit.addEventListener('click', () => startEmailEdit(email));
    const history = document.createElement('button');
    history.type = 'button';
    history.className = 'button button-quiet icon-btn';
    history.textContent = '⟲';
    history.title = 'Change history';
    history.setAttribute('aria-label', `Show history for ${email.email}`);
    history.addEventListener('click', () => showEmailHistory(email));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button button-quiet button-danger icon-btn';
    remove.textContent = '✕';
    remove.title = 'Delete record';
    remove.setAttribute('aria-label', `Delete ${email.email}`);
    remove.addEventListener('click', () => deleteEmail(email.id));
    const move = document.createElement('button');
    move.type = 'button';
    move.className = 'button button-quiet icon-btn';
    move.textContent = '⇄';
    move.title = 'Move to another sub list';
    move.setAttribute('aria-label', `Move ${email.email} to another sub list`);
    move.addEventListener('click', () => startMoveEmail(email));
    if (datasetKey === 'bad') {
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'button button-quiet restore-btn';
      restore.textContent = '↩ Restore';
      restore.title = 'Restore this record to Main';
      restore.setAttribute('aria-label', `Restore ${email.email} to Main`);
      restore.addEventListener('click', () => restoreRecord(email.id));
      actionWrap.append(restore, history, edit, remove);
    } else {
      actionWrap.append(history, edit, move, remove);
    }
    actions.appendChild(actionWrap);
    row.appendChild(actions);
    body.appendChild(row);
  });
  table.appendChild(body);
  container.appendChild(table);
}

function showEmailHistory(email) {
  const history = Array.isArray(email.change_history) ? email.change_history : [];
  byId('emailHistoryTitle').textContent = email.email || 'Email record history';
  byId('emailHistoryCreated').textContent = `Created: ${email.created_at || 'Unknown (not tracked before history was enabled)'}`;
  const details = byId('emailHistoryDetails');
  details.replaceChildren();
  if (history.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'panel-hint';
    empty.textContent = 'No field changes have been tracked yet.';
    details.appendChild(empty);
  } else {
    const table = document.createElement('table');
    const head = document.createElement('thead');
    const headerRow = document.createElement('tr');
    ['Field', 'Previous value', 'New value', 'Changed at'].forEach((label) => {
      const cell = document.createElement('th');
      cell.textContent = label;
      headerRow.appendChild(cell);
    });
    head.appendChild(headerRow);
    table.appendChild(head);
    const body = document.createElement('tbody');
    history.map((change, index) => ({ change, index })).reverse().forEach(({ change, index }) => {
      const row = document.createElement('tr');
      [
        emailFieldLabels[change.field] || change.field,
        change.previous_value,
        historyNewValue(email, history, index),
        change.changed_at
      ].forEach((value) => {
        const cell = document.createElement('td');
        cell.textContent = value || '—';
        row.appendChild(cell);
      });
      body.appendChild(row);
    });
    table.appendChild(body);
    details.appendChild(table);
  }
  byId('emailHistoryPanel').hidden = false;
  byId('emailHistoryPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function historyNewValue(email, history, index) {
  const change = history[index];
  if (Object.prototype.hasOwnProperty.call(change, 'new_value')) return String(change.new_value || '');
  const nextChange = history.slice(index + 1).find((entry) => entry.field === change.field);
  return String(nextChange ? nextChange.previous_value || '' : email[change.field] || '');
}

function createEmailDetailLine(parent, lineNumber, marker, field, value, kind, searchTerm) {
  const line = document.createElement('div');
  line.className = `email-detail-line${kind ? ` email-detail-line-${kind}` : ''}`;
  const number = document.createElement('span');
  number.className = 'email-detail-line-number';
  number.textContent = String(lineNumber);
  const markerCell = document.createElement('span');
  markerCell.className = 'email-detail-line-marker';
  markerCell.textContent = marker;
  const code = document.createElement('code');
  const label = document.createElement('span');
  label.className = 'email-detail-line-label';
  label.textContent = `${emailFieldLabels[field] || field}: `;
  code.appendChild(label);
  const displayValue = String(value || '') || '—';
  if (searchTerm && listSearchFields.includes(field)) appendHighlightedText(code, displayValue, searchTerm);
  else code.appendChild(document.createTextNode(displayValue));
  line.append(number, markerCell, code);
  parent.appendChild(line);
}

function renderEmailDetailView(list, searchTerm) {
  const container = byId('emailDetailView');
  container.replaceChildren();
  const note = document.createElement('div');
  note.className = 'email-detail-note';
  note.textContent = 'Read-only record details. Red lines show previous values; green lines show the recorded new values.';
  container.appendChild(note);
  const emails = visibleRecords(list);
  if (emails.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = emailsFor(list).length === 0 ? 'No email records in this list yet.' : 'No records match the current filters.';
    container.appendChild(empty);
    return;
  }

  emails.forEach((email) => {
    const history = Array.isArray(email.change_history) ? email.change_history : [];
    const record = document.createElement('article');
    record.className = `email-detail-record${history.length ? ' email-detail-record-changed' : ''}`;
    const header = document.createElement('div');
    header.className = 'email-detail-record-header';
    const title = document.createElement('h3');
    title.textContent = email.email || 'Email record';
    const badge = document.createElement('span');
    badge.className = `email-detail-badge${history.length ? ' email-detail-badge-changed' : ''}`;
    badge.textContent = history.length
      ? `${history.length} tracked change${history.length === 1 ? '' : 's'}`
      : 'No tracked changes';
    const created = document.createElement('span');
    created.className = 'email-detail-created';
    created.textContent = `Created: ${email.created_at || 'Unknown'}`;
    header.append(title, badge, created);

    const editor = document.createElement('div');
    editor.className = 'email-detail-editor';
    editor.setAttribute('role', 'region');
    editor.setAttribute('aria-label', `Read-only details for ${email.email || 'email record'}`);
    const currentHeading = document.createElement('div');
    currentHeading.className = 'email-detail-section-title';
    currentHeading.textContent = 'Current record';
    editor.appendChild(currentHeading);
    let lineNumber = 1;
    emailDetailFields.forEach((field) => {
      createEmailDetailLine(editor, lineNumber, ' ', field, email[field], '', searchTerm);
      lineNumber += 1;
    });

    const changesHeading = document.createElement('div');
    changesHeading.className = 'email-detail-section-title';
    changesHeading.textContent = 'Change history';
    editor.appendChild(changesHeading);
    if (history.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'email-detail-no-changes';
      empty.textContent = 'No field changes have been tracked for this record.';
      editor.appendChild(empty);
    } else {
      history.map((change, index) => ({ change, index })).reverse().forEach(({ change, index }) => {
        const changeMeta = document.createElement('div');
        changeMeta.className = 'email-detail-change-meta';
        changeMeta.textContent = `${emailFieldLabels[change.field] || change.field} · ${change.changed_at || 'Date unknown'}`;
        editor.appendChild(changeMeta);
        createEmailDetailLine(editor, lineNumber, '-', change.field, change.previous_value, 'removed', searchTerm);
        lineNumber += 1;
        createEmailDetailLine(editor, lineNumber, '+', change.field, historyNewValue(email, history, index), 'added', searchTerm);
        lineNumber += 1;
      });
    }
    record.append(header, editor);
    container.appendChild(record);
  });
}

function renderActionGroups() {
  const container = byId('actionGroups');
  container.replaceChildren();
  actionGroups.forEach((group) => {
    const section = document.createElement('section');
    section.className = 'action-group';
    const heading = document.createElement('h3');
    heading.textContent = group.label;
    const head = document.createElement('div');
    head.className = 'action-group-head';
    head.appendChild(heading);
    if (group.key.startsWith('custom_')) {
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'action-remove';
      rename.title = 'Rename this action list';
      rename.setAttribute('aria-label', `Rename ${group.label}`);
      rename.textContent = '✎';
      rename.addEventListener('click', () => renameActionList(group));
      const removeList = document.createElement('button');
      removeList.type = 'button';
      removeList.className = 'action-remove';
      removeList.title = 'Delete this action list';
      removeList.setAttribute('aria-label', `Delete ${group.label}`);
      removeList.textContent = '×';
      removeList.addEventListener('click', () => deleteActionList(group));
      head.append(rename, removeList);
    }
    const items = document.createElement('div');
    items.className = 'action-list';
    (appData.actions[group.key] || []).forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'action-item';
      const text = document.createElement('span');
      text.textContent = item.action;
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'action-remove';
      edit.setAttribute('aria-label', `Edit ${item.action}`);
      edit.title = 'Edit action';
      edit.textContent = '✎';
      edit.addEventListener('click', () => editAction(group.key, index));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'action-remove';
      remove.setAttribute('aria-label', `Remove ${item.action}`);
      remove.title = 'Remove action';
      remove.textContent = '×';
      remove.addEventListener('click', () => deleteAction(group.key, index));
      row.append(text, edit, remove);
      items.appendChild(row);
    });
    const form = document.createElement('form');
    form.className = 'action-add';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 160;
    input.placeholder = 'Add an action';
    input.setAttribute('aria-label', `New ${group.label} action`);
    const add = document.createElement('button');
    add.type = 'submit';
    add.className = 'button button-quiet';
    add.textContent = 'Add';
    form.append(input, add);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const action = input.value.trim();
      if (!action) return;
      if (!appData.actions[group.key]) appData.actions[group.key] = [];
      appData.actions[group.key].push({ index: appData.actions[group.key].length + 1, action });
      input.value = '';
      setStatus(`Added "${action}" to ${group.label.toLowerCase()}.`);
      render();
    });
    section.append(head, items, form);
    container.appendChild(section);
  });
}

function assignedActionsForGroup(list, groupKey) {
  return list.actions.filter((item) => item.group === groupKey);
}

function setAssignedActionsForGroup(list, groupKey, actions) {
  const otherActions = list.actions.filter((item) => item.group !== groupKey);
  list.actions = actionGroups.flatMap(({ key }) => (
    key === groupKey ? actions : otherActions.filter((item) => item.group === key)
  )).concat(otherActions.filter((item) => !actionGroups.some(({ key }) => key === item.group)));
}

function renderAssignedActions(list) {
  const container = byId('assignedActions');
  container.replaceChildren();
  const groups = list.actions.some((item) => item.group === 'other')
    ? [...actionGroups, { key: 'other', label: 'Uncategorized' }]
    : actionGroups;
  groups.forEach((group) => {
    const section = document.createElement('section');
    section.className = 'assigned-day-group';
    const heading = document.createElement('h3');
    heading.textContent = group.label;
    const sectionContents = [heading];
    const libraryActions = appData.actions[group.key] || [];
    if (libraryActions.length > 0) {
      const select = document.createElement('select');
      select.className = 'assigned-day-select';
      select.setAttribute('aria-label', `Add ${group.label} action`);
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = `＋ Add ${group.label} action`;
      select.appendChild(placeholder);
      libraryActions.forEach((item, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = item.action;
        option.disabled = list.actions.some((assigned) => assigned.group === group.key && assigned.action === item.action);
        select.appendChild(option);
      });
      select.disabled = !libraryActions.some((item) => (
        !list.actions.some((assigned) => assigned.group === group.key && assigned.action === item.action)
      ));
      select.addEventListener('change', () => {
        const choice = libraryActions[Number(select.value)];
        if (choice && !list.actions.some((assigned) => assigned.group === group.key && assigned.action === choice.action)) {
          list.actions.push({ group: group.key, action: choice.action });
          updateListMetadata(list);
        }
        render();
      });
      sectionContents.push(select);
    }

    const items = document.createElement('div');
    items.className = 'assigned-day-actions';
    const groupActions = assignedActionsForGroup(list, group.key);
    if (groupActions.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'muted';
      empty.textContent = 'No actions assigned.';
      items.appendChild(empty);
    }
    groupActions.forEach((action, index) => {
      const row = document.createElement('div');
      row.className = 'assigned-action';
      row.draggable = true;
      row.dataset.index = String(index);
      const handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.textContent = '⠿';
      const text = document.createElement('span');
      text.textContent = action.action;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'action-remove';
      remove.setAttribute('aria-label', `Remove assigned action ${action.action}`);
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        const remaining = assignedActionsForGroup(list, group.key);
        remaining.splice(index, 1);
        setAssignedActionsForGroup(list, group.key, remaining);
        updateListMetadata(list);
        render();
      });
      row.addEventListener('dragstart', (event) => {
        draggedAssignedAction = { groupKey: group.key, index };
        row.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
      });
      row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        draggedAssignedAction = null;
      });
      row.addEventListener('dragover', (event) => event.preventDefault());
      row.addEventListener('drop', (event) => {
        event.preventDefault();
        const targetIndex = Number(row.dataset.index);
        if (!draggedAssignedAction || draggedAssignedAction.groupKey !== group.key || draggedAssignedAction.index === targetIndex) return;
        const reordered = assignedActionsForGroup(list, group.key);
        const [moved] = reordered.splice(draggedAssignedAction.index, 1);
        const insertionIndex = draggedAssignedAction.index < targetIndex ? targetIndex - 1 : targetIndex;
        reordered.splice(insertionIndex, 0, moved);
        setAssignedActionsForGroup(list, group.key, reordered);
        updateListMetadata(list);
        render();
      });
      row.append(handle, text, remove);
      items.appendChild(row);
    });
    sectionContents.push(items);
    section.append(...sectionContents);
    container.appendChild(section);
  });
}

function startEmailEdit(email) {
  editingEmailId = email.id;
  byId('emailFormTitle').textContent = 'Edit email record';
  byId('emailAddress').value = email.email;
  byId('emailPassword').value = email.password;
  byId('emailProxy').value = email.proxy;
  byId('emailProxyPort').value = email.proxy_port;
  byId('emailBackup').value = email.backup_email;
  byId('emailAuth').value = email.authontication_code;
  byId('emailBackupCode').value = email.backup_code;
  byId('emailUpdateKey').value = email.the_last_update_key;
  byId('emailComments').value = email.comments;
  byId('emailForm').hidden = false;
  byId('emailAddress').focus();
}

function resetEmailForm() {
  editingEmailId = null;
  byId('emailForm').reset();
  byId('emailForm').hidden = true;
  byId('emailFormTitle').textContent = 'New email record';
}

async function deleteEmail(id) {
  const list = currentList();
  const email = emailsFor(list).find((record) => record.id === id);
  if (!email) return;
  const inBad = datasetKey === 'bad';
  if (!inBad && !badPersistenceReady) {
    setStatus('Cannot delete: data/badRecords.json could not be loaded, so this record would be lost. Fix or remove that file and restart.', true);
    return;
  }
  const confirmed = await askConfirm({
    title: inBad ? 'Delete permanently?' : 'Delete this record?',
    message: inBad
      ? `${email.email} will be removed from Bad Records for good. This can't be undone.`
      : `${email.email} will be removed from this list and moved to Bad Records.`,
    confirmLabel: inBad ? 'Delete permanently' : 'Delete record',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  if (inBad) logTrendExit('deleted', [email], list);
  else moveRecordsToBad(list, [email]);
  list.data.email_list = emailsFor(list).filter((record) => record.id !== id);
  updateListMetadata(list);
  render();
  setStatus(inBad ? `Permanently deleted ${email.email}.` : `Moved ${email.email} to Bad Records.`);
}

function reindexActions(key) {
  appData.actions[key].forEach((item, index) => { item.index = index + 1; });
}

async function editAction(key, index) {
  const existing = appData.actions[key][index];
  const replacement = await askText({
    title: 'Edit action',
    message: 'Copies of this action already assigned to your lists are renamed too.',
    inputLabel: 'Action name',
    inputValue: existing.action,
    confirmLabel: 'Save'
  });
  if (replacement === null || !replacement.trim()) return;
  const next = replacement.trim();
  appData.all_sub_lists.forEach((list) => {
    list.actions = list.actions.map((action) => (
      action.group === key && action.action === existing.action ? { ...action, action: next } : action
    ));
  });
  existing.action = next;
  render();
  setStatus('Action updated.');
}

function deleteAction(key, index) {
  const [removed] = appData.actions[key].splice(index, 1);
  reindexActions(key);
  render();
  setStatus(`Removed "${removed.action}" from the action library. Assigned copies are unchanged.`);
}

function createList() {
  activeSection = 'main';
  render();
  byId('newListForm').reset();
  byId('newListPanel').hidden = false;
  byId('newListName').focus();
}

function parseProxyList(value) {
  return String(value || '').split(/[\r\n;]+/).map((proxy) => proxy.trim()).filter(Boolean);
}

async function createListFromForm(event) {
  event.preventDefault();
  const name = byId('newListName').value.trim();
  const tag = byId('newListTag').value.trim();
  let emails;
  try {
    emails = dataUtils.parseImportedEmails(byId('newListRows').value, byId('importFormat').value, tag);
  } catch (error) {
    setStatus(error.message, true);
    return;
  }

  const proxies = parseProxyList(byId('proxyList').value);
  if (proxies.length > 0 && proxies.length < emails.length) {
    const confirmed = await confirmProxyReuse(proxies.length, emails.length);
    if (!confirmed) return;
    for (let index = proxies.length; index < emails.length; index += 1) {
      proxies.push(proxies[Math.floor(Math.random() * proxies.length)]);
    }
  } else if (proxies.length > emails.length && emails.length > 0) {
    const confirmed = await confirmProxyTrim(proxies.length, emails.length);
    if (!confirmed) return;
  }
  const listComments = byId('newListComments').value.trim();
  emails.forEach((email, index) => {
    if (proxies.length > 0) {
      email.proxy = proxies[index];
    }
    // The sub list comment is the default comment of its emails; a comment given in the import wins.
    if (!email.comments) email.comments = listComments;
  });

  const list = {
    name,
    tag,
    comments: listComments,
    the_last_update_name: '',
    created_date: now(),
    last_edit_date: now(),
    read_data: '',
    row_data: '',
    excel_file_path: '',
    actions: [],
    data: { email_list: emails },
    id: makeId()
  };
  appData.all_sub_lists.push(list);
  selectedListId = list.id;
  expandedListTags.add(tag || 'Untagged');
  byId('newListPanel').hidden = true;
  updateListMetadata(list);
  render();
  setStatus(`Created "${name}" with ${emails.length} email record${emails.length === 1 ? '' : 's'}.`);
}

function applyRecordUpdates(event) {
  event.preventDefault();
  const list = currentList();
  if (!list) return;

  const field = byId('updateField').value;
  let updates;
  try {
    updates = dataUtils.parseImportedEmails(byId('updateRows').value, byId('updateFormat').value, list.tag);
  } catch (error) {
    setStatus(error.message, true);
    return;
  }
  if (updates.length === 0) {
    setStatus('Paste at least one updated row.', true);
    return;
  }

  let counts;
  try {
    counts = dataUtils.applyEmailUpdates(emailsFor(list), updates, field, now());
  } catch (error) {
    setStatus(error.message, true);
    return;
  }
  if (counts.changed > 0) updateListMetadata(list);
  byId('updateRecordsForm').reset();
  byId('updateRecordsForm').hidden = true;
  render();
  setStatus(
    `Updated ${counts.changed} record${counts.changed === 1 ? '' : 's'}; ${counts.unchanged} unchanged; ${counts.unmatched} unmatched; ${counts.ambiguous} ambiguous.`,
    counts.unmatched > 0 || counts.ambiguous > 0
  );
}

async function assignProxiesToCurrentList(event) {
  event.preventDefault();
  const list = currentList();
  if (!list) return;

  const emails = emailsFor(list);
  let proxies = parseProxyList(byId('assignProxiesRows').value);
  if (proxies.length === 0) {
    setStatus('Paste at least one proxy IP.', true);
    return;
  }

  if (proxies.length < emails.length) {
    const confirmed = await confirmProxyReuse(proxies.length, emails.length);
    if (!confirmed) return;
    const providedProxies = proxies.slice();
    while (proxies.length < emails.length) {
      proxies.push(providedProxies[Math.floor(Math.random() * providedProxies.length)]);
    }
  } else if (proxies.length > emails.length) {
    const confirmed = await confirmProxyTrim(proxies.length, emails.length);
    if (!confirmed) return;
    proxies = proxies.slice(0, emails.length);
  }

  const editedAt = now();
  let changed = 0;
  emails.forEach((email, index) => {
    if (email.proxy === proxies[index]) return;
    dataUtils.appendEmailChangeHistory(email, 'proxy', email.proxy, editedAt, proxies[index]);
    email.proxy = proxies[index];
    email.the_last_update_key = 'proxy';
    email.last_time_edited = editedAt;
    changed += 1;
  });
  if (changed > 0) updateListMetadata(list);
  byId('assignProxiesForm').reset();
  byId('assignProxiesForm').hidden = true;
  render();
  setStatus(`Proxy assignment complete: ${changed} record${changed === 1 ? '' : 's'} updated, ${emails.length - changed} unchanged.`);
}

let dialogState = null;

function showDialog(options) {
  if (dialogState) closeDialog(false);
  return new Promise((resolve) => {
    const hasInput = typeof options.inputValue === 'string';
    const kind = options.kind || 'question';
    byId('dialogBox').dataset.kind = kind;
    byId('dialogIcon').textContent = { danger: '!', question: '?', edit: '✎' }[kind] || '?';
    byId('dialogTitle').textContent = options.title;
    byId('dialogMessage').textContent = options.message || '';
    byId('dialogMessage').hidden = !options.message;
    byId('dialogField').hidden = !hasInput;
    byId('dialogFieldLabel').textContent = options.inputLabel || '';
    byId('dialogInput').value = hasInput ? options.inputValue : '';
    byId('dialogConfirm').textContent = options.confirmLabel || 'Confirm';
    byId('dialogConfirm').classList.toggle('button-destructive', Boolean(options.danger));
    byId('dialogCancel').textContent = options.cancelLabel || 'Cancel';
    dialogState = { resolve, hasInput, returnFocus: document.activeElement };
    byId('dialogLayer').hidden = false;
    if (hasInput) {
      byId('dialogInput').focus();
      byId('dialogInput').select();
    } else {
      // Destructive questions start on Cancel so Enter can't delete by accident.
      (options.danger ? byId('dialogCancel') : byId('dialogConfirm')).focus();
    }
  });
}

function closeDialog(confirmed) {
  if (!dialogState) return;
  const { resolve, hasInput, returnFocus } = dialogState;
  dialogState = null;
  const value = byId('dialogInput').value;
  byId('dialogLayer').hidden = true;
  if (returnFocus && document.contains(returnFocus) && typeof returnFocus.focus === 'function') returnFocus.focus();
  resolve(confirmed ? (hasInput ? value : true) : (hasInput ? null : false));
}

const askConfirm = (options) => showDialog(options);
const askText = (options) => showDialog({ kind: 'edit', ...options });
const confirmProxyReuse = (proxyCount, emailCount) => askConfirm({
  title: 'Not enough proxies',
  message: `You provided ${proxyCount} proxies for ${emailCount} email records. Randomly reuse proxies for the remaining ${emailCount - proxyCount} records?`,
  confirmLabel: 'Reuse proxies'
});
const confirmProxyTrim = (proxyCount, emailCount) => askConfirm({
  title: 'More proxies than records',
  message: `You provided ${proxyCount} proxies for ${emailCount} email records. Use only the first ${emailCount}?`,
  confirmLabel: `Use first ${emailCount}`
});

byId('dialogConfirm').addEventListener('click', () => closeDialog(true));
byId('dialogCancel').addEventListener('click', () => closeDialog(false));
document.querySelector('.dialog-backdrop').addEventListener('click', () => closeDialog(false));
byId('dialogInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    closeDialog(true);
  }
});
// Capture phase: while a dialog is open it owns Esc, Tab and shortcuts.
document.addEventListener('keydown', (event) => {
  if (!dialogState) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeDialog(false);
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    event.stopPropagation();
  } else if (event.key === 'Tab') {
    const items = [...byId('dialogBox').querySelectorAll('input, button')].filter((el) => !el.closest('[hidden]') && !el.disabled);
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
}, true);

function copyCell(value, label) {
  ipcRenderer.invoke('clipboard:write', value)
    .then(() => setStatus(`Copied ${label.toLowerCase()} to the clipboard.`))
    .catch((error) => setStatus(`Could not copy: ${error.message}`, true));
}

byId('toggleSecretsBtn').addEventListener('click', () => {
  showSecrets = !showSecrets;
  const list = currentList();
  if (list) renderEmailTable(list);
});
byId('recordFilter').addEventListener('input', () => {
  const list = currentList();
  if (list) renderEmailTable(list);
});

// Bad Records date filter. If the open list has nothing on those dates, the first list that has is opened.
['badDatePreset', 'badDateFrom', 'badDateTo'].forEach((id) => byId(id).addEventListener('change', () => {
  const range = badDateRange();
  const has = (list) => emailsFor(list).some((record) => inBadDateRange(record, list, range));
  const open = currentList();
  if (range && open && !has(open)) {
    const match = appData.all_sub_lists.find(has);
    if (match) {
      selectedListId = match.id;
      selectedRecordIds.clear();
    }
  }
  render();
}));

// Export > Load in _MAILS file: one entry per saved worker (Main only).
let mailWorkers = [];

// Selected records, otherwise the ticked sub lists, otherwise the open sub list (with its filters).
function mailRecords(list) {
  const selected = selectedRecords(list);
  return selected.length > 0 ? selected : exportRecords(list).records;
}

function renderLoadMails() {
  const box = byId('loadMailsItems');
  box.replaceChildren();
  const list = currentList();
  if (datasetKey === 'bad' || !list) return;
  const count = mailRecords(list).length;
  box.appendChild(Object.assign(document.createElement('div'), { className: 'menu-divider' }));
  (mailWorkers.length ? mailWorkers : ['']).forEach((tag) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item';
    item.textContent = `Load in _MAILS file${mailWorkers.length > 1 ? ` on ${tag}` : ''} (${count})`;
    item.disabled = count === 0;
    item.addEventListener('click', () => loadInMails(tag));
    box.appendChild(item);
  });
}

async function refreshMailWorkers() {
  const reply = await ipcRenderer.invoke('remote:get-config');
  if (!reply.ok) {
    setStatus(reply.error || 'Could not read the saved workers.', true);
    return;
  }
  mailWorkers = reply.servers.map((server) => server.workertag);
  renderLoadMails();
}

async function loadInMails(workertag) {
  const list = currentList();
  if (!list) return;
  const records = mailRecords(list);
  if (!workertag) {
    setStatus('No worker is saved. Add one in Settings > Remote Server Settings.', true);
    return;
  }
  const busy = () => remoteActions.isWorkerBusy(workertag);
  const busyMessage = `An action is running on ${workertag}, so its _MAILS file was not changed.`;
  if (busy()) {
    setStatus(busyMessage, true);
    return;
  }
  const count = `${records.length} record${records.length === 1 ? '' : 's'}`;
  const confirmed = await askConfirm({
    title: `Load into _MAILS on ${workertag}?`,
    message: `The _MAILS file on ${workertag} will be replaced with ${count}.`,
    confirmLabel: 'Load'
  });
  if (!confirmed) return;
  if (busy()) {
    setStatus(busyMessage, true);
    return;
  }
  try {
    const reply = await ipcRenderer.invoke('remote:write-mails', { workertag, text: dataUtils.formatRawCopyData(records) });
    if (!reply.ok) throw new Error(reply.error || 'The worker did not save the mail file.');
    setStatus(`Loaded ${count} into _MAILS on ${workertag}.`);
  } catch (error) {
    setStatus(`Could not load _MAILS: ${error.message}`, true);
  }
}

byId('loadMailsItems').closest('details').addEventListener('toggle', (event) => {
  if (event.target.open) refreshMailWorkers();
});

// Left menu: collapse to icons only, for small screens (button or Ctrl+B). The choice is remembered.
function setNavCollapsed(collapsed) {
  document.querySelector('.app-shell').classList.toggle('is-nav-collapsed', collapsed);
  const toggle = byId('navToggle');
  toggle.textContent = collapsed ? '»' : '« Collapse menu';
  toggle.title = collapsed ? 'Show menu and lists (Ctrl+B)' : 'Collapse menu (Ctrl+B)';
  toggle.setAttribute('aria-label', toggle.title);
  toggle.setAttribute('aria-expanded', String(!collapsed));
  document.querySelectorAll('[data-app-section]').forEach((item) => {
    const name = item.querySelector('.nav-text');
    if (name) item.title = collapsed ? name.textContent : '';
  });
  try { localStorage.setItem('navCollapsed', collapsed ? '1' : ''); } catch (error) { /* only a convenience */ }
}
const navCollapsed = () => document.querySelector('.app-shell').classList.contains('is-nav-collapsed');
byId('navToggle').addEventListener('click', () => setNavCollapsed(!navCollapsed()));
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyB') {
    event.preventDefault();
    setNavCollapsed(!navCollapsed());
  }
});
setNavCollapsed((() => { try { return localStorage.getItem('navCollapsed') === '1'; } catch (error) { return false; } })());

// Dropdown menus close when clicking elsewhere or choosing an item.
document.addEventListener('click', (event) => {
  document.querySelectorAll('details.menu[open]').forEach((menu) => {
    if (!menu.contains(event.target) || event.target.closest('.menu-item')) menu.removeAttribute('open');
  });
});

// Dialogs: forms stay in the DOM, an overlay shows whenever one is visible.
const modalCloseButtons = {
  newListPanel: 'cancelNewListBtn',
  updateRecordsForm: 'cancelUpdateBtn',
  assignProxiesForm: 'cancelAssignProxiesBtn',
  removeRecordsForm: 'cancelRemoveRecordsBtn',
  moveEmailForm: 'cancelMoveEmailBtn',
  bulkEditForm: 'cancelBulkEditBtn',
  emailForm: 'cancelEmailBtn',
  emailHistoryPanel: 'closeEmailHistoryBtn'
};
const openModalId = () => Object.keys(modalCloseButtons).find((id) => !byId(id).hidden) || null;
const closeOpenModal = () => {
  const id = openModalId();
  if (id) byId(modalCloseButtons[id]).click();
};
const modalObserver = new MutationObserver(() => { byId('modalOverlay').hidden = !openModalId(); });
Object.keys(modalCloseButtons).forEach((id) => modalObserver.observe(byId(id), { attributes: true, attributeFilter: ['hidden'] }));
byId('modalOverlay').addEventListener('click', closeOpenModal);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeOpenModal();
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    byId('listSearch').focus();
  }
});

document.querySelectorAll('[data-app-section]').forEach((button) => {
  button.addEventListener('click', () => {
    activeSection = button.dataset.appSection;
    render();
  });
});
byId('themeMode').addEventListener('change', () => {
  appData.appearance.mode = byId('themeMode').value;
  applyAppearance();
  scheduleAutosave();
  setStatus(`Changed to ${appData.appearance.mode} theme.`);
});
byId('themeAccent').addEventListener('input', () => {
  appData.appearance.accent = byId('themeAccent').value;
  applyAppearance();
  scheduleAutosave();
});
byId('resetThemeBtn').addEventListener('click', () => {
  appData.appearance = { mode: 'light', accent: '#4169e1' };
  applyAppearance();
  scheduleAutosave();
  setStatus('Appearance reset to defaults.');
});
byId('addListBtn').addEventListener('click', createList);
byId('welcomeAddBtn').addEventListener('click', createList);
byId('cancelNewListBtn').addEventListener('click', () => {
  byId('newListPanel').hidden = true;
  render();
});
byId('newListForm').addEventListener('submit', createListFromForm);
byId('updateRecordsBtn').addEventListener('click', () => {
  resetEmailForm();
  byId('assignProxiesForm').hidden = true;
  byId('updateRecordsForm').hidden = false;
  byId('updateRows').focus();
});
byId('cancelUpdateBtn').addEventListener('click', () => {
  byId('updateRecordsForm').reset();
  byId('updateRecordsForm').hidden = true;
});
byId('updateRecordsForm').addEventListener('submit', applyRecordUpdates);
byId('assignProxiesBtn').addEventListener('click', () => {
  resetEmailForm();
  byId('updateRecordsForm').hidden = true;
  byId('assignProxiesForm').hidden = false;
  byId('assignProxiesRows').focus();
});
byId('cancelAssignProxiesBtn').addEventListener('click', () => {
  byId('assignProxiesForm').reset();
  byId('assignProxiesForm').hidden = true;
});
byId('assignProxiesForm').addEventListener('submit', assignProxiesToCurrentList);
byId('removeRecordsBtn').addEventListener('click', () => {
  resetEmailForm();
  byId('updateRecordsForm').hidden = true;
  byId('assignProxiesForm').hidden = true;
  byId('removeRecordsForm').hidden = false;
  byId('removeRecordsRows').focus();
});
byId('cancelRemoveRecordsBtn').addEventListener('click', () => {
  byId('removeRecordsForm').reset();
  byId('removeRecordsForm').hidden = true;
});
byId('removeRecordsForm').addEventListener('submit', removeRecordsFromList);
byId('updateFormat').addEventListener('change', (event) => {
  byId('updateRows').placeholder = event.target.value === 'excel'
    ? 'Paste rows copied from Excel (columns separated by tabs)'
    : 'email;password;proxy;proxy_port;backup_email;auth_code:...;backup_code';
});
byId('importFormat').addEventListener('change', (event) => {
  byId('newListRows').placeholder = event.target.value === 'excel'
    ? 'Paste rows copied from Excel (columns separated by tabs)'
    : 'email;password;proxy;proxy_port;auth_code:...;backup_code';
});
byId('listForm').addEventListener('input', (event) => {
  const list = currentList();
  if (!list) return;
  const fields = {
    listName: 'name',
    listTag: 'tag',
    listComments: 'comments',
    lastUpdateName: 'the_last_update_name'
  };
  const field = fields[event.target.id];
  if (field) {
    list[field] = event.target.value;
    list.last_edit_date = now();
    byId('pageTitle').textContent = list.name || 'Untitled list';
    byId('pageSubtitle').textContent = `${list.tag ? `${list.tag} · ` : ''}${emailsFor(list).length} email records${list.active && datasetKey !== 'bad' ? ' · Active' : ''}`;
    renderListNav();
    scheduleAutosave();
  }
});
byId('listSearch').addEventListener('input', renderListNav);
byId('listSearch').addEventListener('input', () => {
  byId('clearSearchBtn').hidden = byId('listSearch').value === '';
});
byId('clearSearchBtn').addEventListener('click', () => {
  byId('listSearch').value = '';
  byId('listSearch').dispatchEvent(new Event('input'));
  byId('listSearch').focus();
});
try {
  byId('appVersionLabel').textContent = `v${require('./package.json').version}`;
} catch (error) { /* the version label stays empty */ }
byId('listForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const list = currentList();
  if (!list) return;
  list.name = byId('listName').value.trim() || 'Untitled list';
  list.tag = byId('listTag').value.trim();
  list.comments = byId('listComments').value.trim();
  list.the_last_update_name = byId('lastUpdateName').value.trim();
  updateListMetadata(list);
  render();
  setStatus(`Saved details for "${list.name}".`);
});
byId('deleteListBtn').addEventListener('click', async () => {
  const list = currentList();
  if (!list) return;
  const count = emailsFor(list).length;
  const inBad = datasetKey === 'bad';
  if (!inBad && !badPersistenceReady) {
    setStatus('Cannot delete: data/badRecords.json could not be loaded, so this list would be lost. Fix or remove that file and restart.', true);
    return;
  }
  const records = `${count} email record${count === 1 ? '' : 's'}`;
  const confirmed = await askConfirm({
    title: inBad ? 'Delete permanently?' : 'Delete this list?',
    message: inBad
      ? `"${list.name}" and its ${records} will be removed from Bad Records for good. This can't be undone.`
      : `"${list.name}" and its ${records} will be removed and moved to Bad Records.`,
    confirmLabel: inBad ? 'Delete permanently' : 'Delete list',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  if (inBad) logTrendExit('deleted', emailsFor(list), list);
  else moveRecordsToBad(list, emailsFor(list));
  appData.all_sub_lists = appData.all_sub_lists.filter((item) => item.id !== list.id);
  selectedListId = appData.all_sub_lists.length ? appData.all_sub_lists[0].id : null;
  resetEmailForm();
  render();
  setStatus(inBad ? `Permanently deleted "${list.name}".` : `Moved "${list.name}" to Bad Records.`);
});
byId('restoreListBtn').addEventListener('click', restoreList);
byId('addEmailBtn').addEventListener('click', () => {
  editingEmailId = null;
  byId('emailForm').reset();
  byId('emailFormTitle').textContent = 'New email record';
  const currentSubList = currentList();
  byId('emailComments').value = currentSubList ? String(currentSubList.comments || '') : '';
  byId('emailForm').hidden = false;
  byId('emailAddress').focus();
});
byId('cancelEmailBtn').addEventListener('click', resetEmailForm);
byId('closeEmailHistoryBtn').addEventListener('click', () => {
  byId('emailHistoryPanel').hidden = true;
});
byId('emailForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const list = currentList();
  if (!list) return;
  const edited = emailsFor(list).find((email) => email.id === editingEmailId);
  const editedAt = now();
  const record = {
    ...(edited || {}),
    id: edited ? edited.id : makeId(),
    tag: list.tag,
    email: byId('emailAddress').value.trim(),
    password: byId('emailPassword').value,
    proxy: byId('emailProxy').value.trim(),
    proxy_port: dataUtils.normalizeProxyPort(byId('emailProxyPort').value),
    backup_email: dataUtils.normalizeBackupEmail(byId('emailBackup').value),
    authontication_code: dataUtils.normalizeAuthCode(byId('emailAuth').value),
    backup_code: byId('emailBackupCode').value,
    the_last_update_key: byId('emailUpdateKey').value.trim(),
    last_time_edited: editedAt,
    created_at: edited ? String(edited.created_at || '') : editedAt,
    change_history: edited ? dataUtils.normalizeEmailChangeHistory(edited.change_history) : [],
    comments: byId('emailComments').value.trim()
  };
  if (edited) {
    ['password', 'proxy', 'proxy_port', 'backup_email', 'authontication_code', 'backup_code'].forEach((field) => {
      const previousValue = String(edited[field] || '');
      if (previousValue !== record[field]) {
        dataUtils.appendEmailChangeHistory(record, field, previousValue, editedAt, record[field]);
      }
    });
    Object.assign(edited, record);
  } else {
    emailsFor(list).push(record);
  }
  updateListMetadata(list);
  resetEmailForm();
  render();
  setStatus(`${edited ? 'Updated' : 'Added'} ${record.email}.`);
});
byId('excelViewBtn').addEventListener('click', () => {
  emailView = 'excel';
  render();
});
byId('rawViewBtn').addEventListener('click', () => {
  emailView = 'raw';
  render();
});
byId('detailViewBtn').addEventListener('click', () => {
  emailView = 'detail';
  render();
});
byId('pickListsBtn').addEventListener('click', () => {
  listPickMode = !listPickMode;
  if (!listPickMode) selectedExportListIds.clear();
  render();
});
byId('clearListExportBtn').addEventListener('click', () => {
  selectedExportListIds.clear();
  render();
});
const exportLabel = ({ records, kind, lists }) => {
  const records_ = `${records.length} record${records.length === 1 ? '' : 's'}`;
  if (kind === 'lists') return `${records_} from ${lists.length} list${lists.length === 1 ? '' : 's'}`;
  return `${records.length} ${kind === 'all' ? '' : `${kind} `}record${records.length === 1 ? '' : 's'}`.replace('  ', ' ');
};
byId('copyExcelBtn').addEventListener('click', async () => {
  const list = currentList();
  if (!list) return;
  const exported = exportRecords(list);
  try {
    await ipcRenderer.invoke('clipboard:write', dataUtils.formatEmailData(exported.records, '\t'));
    setStatus(`Copied ${exportLabel(exported)} in Excel format to the clipboard.`);
  } catch (error) {
    setStatus(`Could not copy data: ${error.message}`, true);
  }
});
byId('copyRawBtn').addEventListener('click', async () => {
  const list = currentList();
  if (!list) return;
  const exported = exportRecords(list);
  try {
    await ipcRenderer.invoke('clipboard:write', dataUtils.formatRawCopyData(exported.records));
    setStatus(`Copied ${exportLabel(exported)} as raw text to the clipboard.`);
  } catch (error) {
    setStatus(`Could not copy data: ${error.message}`, true);
  }
});
byId('exportExcelBtn').addEventListener('click', async () => {
  const list = currentList();
  if (!list) return;
  const exported = exportRecords(list);
  try {
    const response = await ipcRenderer.invoke('data:export-excel', {
      name: exported.kind === 'lists'
        ? (exported.lists.length === 1 ? exported.lists[0].name : `${exported.lists.length} selected lists`)
        : exported.kind === 'all' ? list.name : `${list.name} - ${exported.kind}`,
      tag: list.tag,
      email_list: exported.records
    });
    if (!response.canceled) setStatus(`Downloaded Excel file to ${response.filePath}.`);
  } catch (error) {
    setStatus(`Could not create Excel file: ${error.message}`, true);
  }
});
byId('saveBtn').addEventListener('click', async () => {
  try {
    const response = await ipcRenderer.invoke('data:save', JSON.stringify(exportData(mainData)), badPersistenceReady ? JSON.stringify(exportBadData()) : null);
    if (!response.canceled) setStatus(`Exported ${response.names.join(', ')} to ${response.filePath}.`);
  } catch (error) {
    setStatus(`Could not save JSON: ${error.message}`, true);
  }
});
byId('loadBtn').addEventListener('click', async () => {
  try {
    if (appData.all_sub_lists.length > 0) {
      const confirmed = await askConfirm({
        title: 'Replace current data?',
        message: 'Importing a full backup replaces your lists, bad records, workers, actions and proxy data, then reloads the app. Do not import while an action is running. An older data.json export replaces only your lists.',
        confirmLabel: 'Choose file…',
        kind: 'danger',
        danger: true
      });
      if (!confirmed) return;
    }
    const response = await ipcRenderer.invoke('data:open');
    if (response.canceled) return;
    // A full backup is already on disk: reload so every page reads the new files.
    if (response.restored) {
      clearTimeout(autosaveTimer);
      window.location.reload();
      return;
    }
    appData = normalizeData(JSON.parse(response.content));
    mainData = appData;
    const seededActions = initializeActionLibrary();
    applyAppearance();
    activeSection = 'main';
    persistenceReady = true;
    byId('newListPanel').hidden = true;
    selectedListId = appData.all_sub_lists.length ? appData.all_sub_lists[0].id : null;
    resetEmailForm();
    render();
    setStatus(seededActions ? `Opened ${response.filePath} and loaded the default action library.` : `Opened ${response.filePath}.`);
  } catch (error) {
    setStatus(`Could not open JSON: ${error.message}`, true);
  }
});

async function loadBadRecords() {
  try {
    const response = await ipcRenderer.invoke('bad:load-local');
    if (response.found) badData = normalizeData(JSON.parse(response.content), { keepActionGroups: true });
    badPersistenceReady = true;
  } catch (error) {
    setStatus(`Could not load badRecords.json: ${cleanError(error)}. Deleting is disabled until it is fixed.`, true);
  }
}

async function initialize() {
  await loadBadRecords();
  try {
    const response = await ipcRenderer.invoke('data:load-local');
    if (response.found) {
      appData = normalizeData(JSON.parse(response.content));
      mainData = appData;
    }
    applyAppearance();
    const seededActions = initializeActionLibrary();
    persistenceReady = true;
    selectedListId = appData.all_sub_lists.length ? appData.all_sub_lists[0].id : null;
    render();
    if (!response.found && response.searched) setStatus(`No data.json found, starting empty. Looked in: ${response.searched.join(' | ')}`, true);
    else if (seededActions) setStatus('Loaded the default action library.');
    else if (response.found) setStatus(`Loaded ${response.filePath || 'local data.json'}.`);
  } catch (error) {
    applyAppearance();
    render();
    setStatus(`Could not load data.json: ${cleanError(error)}. Changes will not be autosaved.`, true);
  }
}

// ---- App updates (GitHub) ----
let updateResult = null;
let updateBusy = false;
let updateApplied = false;

const cleanError = (error) => String(error && error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const updateAvailable = (result) => Boolean(result && result.configured && !result.error && result.hasUpdate);
const formatSize = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

function applyUpdateSettingsLayout(info) {
  byId('updateVersion').textContent = `Installed version ${info.version}. Checks the latest release on GitHub.`
    + (info.portable ? '' : ' Updating from inside the app only works in the portable .exe.');
}

function renderUpdatePanel() {
  const result = updateResult;
  const box = byId('updateResult');
  const hasUpdate = updateAvailable(result);
  byId('updateBadge').hidden = !(hasUpdate && !updateApplied);
  box.hidden = !result;
  if (!result) return;
  const summary = byId('updateSummary');
  summary.className = 'update-summary';
  byId('updateNotesBox').hidden = !(hasUpdate && !updateApplied && result.release && result.release.notes);
  byId('applyUpdateBtn').hidden = !(hasUpdate && !updateApplied && result.asset && result.portable);
  byId('updateCommit').textContent = '';
  byId('updateNote').textContent = '';

  if (result.error) {
    summary.textContent = result.error;
    summary.classList.add('error');
    return;
  }
  if (!result.configured) {
    summary.textContent = 'Enter your GitHub repository above to enable updates.';
    return;
  }

  const release = result.release || {};
  const when = release.date ? new Date(release.date).toLocaleDateString() : '';
  byId('updateCommit').textContent = `Latest release on ${result.repo}: ${release.name || result.latest}${when ? `, ${when}` : ''}`;
  if (updateApplied) {
    summary.textContent = `Version ${updateApplied.version} downloaded. The app is closing and starting the new version.`;
    summary.classList.add('ok');
    byId('updateNote').textContent = (updateApplied.verified
      ? 'The file matched GitHub\'s checksum. '
      : 'GitHub did not provide a checksum for this file; its size matched the release. ')
      + 'Your data was not changed. The previous .exe was renamed to .old and is deleted automatically after the restart.';
    return;
  }
  if (!hasUpdate) {
    summary.textContent = `You're up to date (version ${result.version}).`;
    summary.classList.add('ok');
    return;
  }
  summary.textContent = `Version ${result.latest} is available (you have ${result.version}).`;
  byId('updateNotesText').textContent = release.notes || '';
  if (!result.asset) byId('updateNote').textContent = 'This release has no .exe file attached, so it cannot be installed from here.';
  else if (!result.portable) byId('updateNote').textContent = 'Updating from inside the app only works in the portable .exe. Download the new version from GitHub instead.';
  else byId('updateNote').textContent = `Download: ${result.asset.name}${result.asset.size ? ` (${formatSize(result.asset.size)})` : ''}. The app replaces itself and restarts when the download finishes.`;
}

async function loadUpdateInfo() {
  try {
    const info = await ipcRenderer.invoke('update:get-config');
    byId('updateRepo').value = info.repo || '';
    applyUpdateSettingsLayout(info);
    return info;
  } catch (error) {
    return null;
  }
}

async function checkForUpdates(silent) {
  if (updateBusy) return;
  updateBusy = true;
  const button = byId('checkUpdateBtn');
  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const result = await ipcRenderer.invoke('update:check');
    updateResult = result;
    if (silent && !updateAvailable(result)) updateResult = null;
    if (silent && updateResult) setStatus('A new version is available. Open Settings to update.');
  } catch (error) {
    updateResult = silent ? null : { error: `Could not check for updates: ${cleanError(error)}` };
  } finally {
    updateBusy = false;
    button.disabled = false;
    button.textContent = 'Check for updates';
    renderUpdatePanel();
  }
}

byId('saveUpdateSourceBtn').addEventListener('click', async () => {
  try {
    const info = await ipcRenderer.invoke('update:set-config', { repo: byId('updateRepo').value });
    byId('updateRepo').value = info.repo;
    applyUpdateSettingsLayout(info);
    setStatus(`Update source saved: ${info.repo}.`);
    updateResult = null;
    updateApplied = false;
    renderUpdatePanel();
  } catch (error) {
    setStatus(cleanError(error), true);
  }
});
byId('checkUpdateBtn').addEventListener('click', () => checkForUpdates(false));

ipcRenderer.on('update:progress', (_event, percent) => {
  if (updateBusy) byId('applyUpdateBtn').textContent = `Downloading… ${percent}%`;
});

byId('applyUpdateBtn').addEventListener('click', async () => {
  if (!updateAvailable(updateResult) || updateBusy) return;
  const confirmed = await askConfirm({
    title: `Update to version ${updateResult.latest}?`,
    message: `Version ${updateResult.latest} will be downloaded from ${updateResult.repo} and saved next to this app, replacing it. The app then closes and starts the new version. Your data folder is not touched.`,
    confirmLabel: 'Download and update'
  });
  if (!confirmed) return;
  updateBusy = true;
  byId('applyUpdateBtn').disabled = true;
  byId('applyUpdateBtn').textContent = 'Downloading…';
  try {
    const outcome = await ipcRenderer.invoke('update:apply');
    updateApplied = outcome.updated > 0 ? outcome : false;
    if (outcome.updated === 0) updateResult = { ...updateResult, hasUpdate: false };
    setStatus(outcome.updated > 0 ? 'Update downloaded. The app will close and start the new version.' : 'Already up to date.');
  } catch (error) {
    setStatus(cleanError(error), true);
  } finally {
    updateBusy = false;
    byId('applyUpdateBtn').disabled = false;
    byId('applyUpdateBtn').textContent = 'Update now';
    renderUpdatePanel();
  }
});

// ---- New action lists (Settings → Action library) ----
async function createActionList() {
  const name = await askText({
    title: 'New action list',
    message: 'Create another list of reusable actions next to Day one, Day two and Day three. Its actions can be assigned to any sub list.',
    inputLabel: 'List name',
    inputValue: '',
    confirmLabel: 'Create list'
  });
  if (name === null) return;
  const label = name.trim().slice(0, 40);
  if (!label) return;
  if (actionGroups.some((group) => group.label.toLowerCase() === label.toLowerCase())) {
    setStatus(`An action list named "${label}" already exists.`, true);
    return;
  }
  const key = `custom_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  mainData.actions[key] = [];
  mainData.custom_action_groups = (mainData.custom_action_groups || []).concat({ key, label });
  syncActionGroups(mainData.custom_action_groups);
  render();
  setStatus(`Created the action list "${label}". Add its actions below.`);
}

async function renameActionList(group) {
  const name = await askText({ title: 'Rename action list', inputLabel: 'List name', inputValue: group.label, confirmLabel: 'Save name' });
  if (name === null) return;
  const label = name.trim().slice(0, 40);
  if (!label || label === group.label) return;
  if (actionGroups.some((other) => other !== group && other.label.toLowerCase() === label.toLowerCase())) {
    setStatus(`An action list named "${label}" already exists.`, true);
    return;
  }
  mainData.custom_action_groups = mainData.custom_action_groups.map((item) => (item.key === group.key ? { ...item, label } : item));
  syncActionGroups(mainData.custom_action_groups);
  render();
  setStatus(`Renamed the action list to "${label}".`);
}

async function deleteActionList(group) {
  const library = (mainData.actions[group.key] || []).length;
  const assigned = mainData.all_sub_lists.reduce((count, list) => count + list.actions.filter((item) => item.group === group.key).length, 0);
  const confirmed = await askConfirm({
    title: `Delete the "${group.label}" action list?`,
    message: `${library} action${library === 1 ? '' : 's'} will be removed from the library and ${assigned} assignment${assigned === 1 ? '' : 's'} from your sub lists.`,
    confirmLabel: 'Delete action list',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  delete mainData.actions[group.key];
  [mainData, badData].forEach((data) => {
    delete data.actions[group.key];
    data.all_sub_lists.forEach((list) => { list.actions = list.actions.filter((item) => item.group !== group.key); });
  });
  mainData.custom_action_groups = mainData.custom_action_groups.filter((item) => item.key !== group.key);
  syncActionGroups(mainData.custom_action_groups);
  render();
  setStatus(`Deleted the action list "${group.label}".`);
}

byId('newActionListBtn').addEventListener('click', createActionList);

// ---- Record filters, selection, hover details ----
const fieldLabels = Object.fromEntries(dataUtils.getEmailColumns());

// Bad Records: the days (YYYY-MM-DD, local time) chosen in the date filter, or null for any date.
function badDateRange() {
  const preset = byId('badDatePreset').value;
  if (datasetKey !== 'bad' || !preset) return null;
  const daysAgo = (count) => {
    const date = new Date();
    date.setDate(date.getDate() - count);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };
  if (preset === 'today') return { from: daysAgo(0), to: daysAgo(0) };
  if (preset === 'yesterday') return { from: daysAgo(1), to: daysAgo(1) };
  if (preset === 'week') return { from: daysAgo(6), to: daysAgo(0) };
  if (preset === 'month') return { from: daysAgo(29), to: daysAgo(0) };
  const from = byId('badDateFrom').value;
  if (preset === 'day') return from ? { from, to: from } : null;
  const to = byId('badDateTo').value;
  return from || to ? { from, to } : null;
}

// Older bad records have no moved_to_bad_at, so their list's last edit date is used (as in Insights).
function inBadDateRange(record, list, range) {
  if (!range) return true;
  const day = trendDay(record.moved_to_bad_at) || trendDay(list.last_edit_date);
  return Boolean(day) && (!range.from || day >= range.from) && (!range.to || day <= range.to);
}

function matchesChangedFilter(email) {
  if (changedFilter.size === 0) return true;
  const history = Array.isArray(email.change_history) ? email.change_history : [];
  if (changedFilter.has('never')) return history.length === 0;
  const fields = new Set(history.map((change) => change.field));
  const keys = [...changedFilter];
  const wanted = keys.filter((key) => !key.startsWith('not:'));
  // "changed" boxes: any of them. "not changed" boxes: all of them.
  return (wanted.length === 0 || wanted.some((key) => fields.has(key)))
    && keys.filter((key) => key.startsWith('not:')).every((key) => !fields.has(key.slice(4)));
}

function visibleRecords(list) {
  const term = byId('recordFilter').value.trim().toLowerCase();
  const range = badDateRange();
  return emailsFor(list).filter((email) => {
    if (term && !recordFilterFields.some((field) => String(email[field] || '').toLowerCase().includes(term))) return false;
    return inBadDateRange(email, list, range) && matchesChangedFilter(email);
  });
}
const filtersActive = () => Boolean(byId('recordFilter').value.trim()) || changedFilter.size > 0 || Boolean(badDateRange());

// What Export copies: every record of the sub lists ticked in the sidebar, otherwise the selected records,
// otherwise whatever passes the filters, otherwise everything.
function exportRecords(list) {
  const pickedLists = pickedExportLists();
  if (pickedLists.length > 0) {
    const range = badDateRange();
    return { records: pickedLists.flatMap((item) => emailsFor(item).filter((record) => inBadDateRange(record, item, range))), kind: 'lists', lists: pickedLists };
  }
  const selected = emailsFor(list).filter((email) => selectedRecordIds.has(email.id));
  if (selected.length > 0) return { records: selected, kind: 'selected' };
  return { records: visibleRecords(list), kind: filtersActive() ? 'filtered' : 'all' };
}

function renderChangedFilterMenu(emails) {
  const menu = byId('changedFilterList');
  menu.replaceChildren();
  const counts = {};
  let never = 0;
  emails.forEach((email) => {
    const history = Array.isArray(email.change_history) ? email.change_history : [];
    if (history.length === 0) never += 1;
    new Set(history.map((change) => change.field)).forEach((field) => { counts[field] = (counts[field] || 0) + 1; });
  });
  const addOption = (key, label, count, parent = menu) => {
    const opposite = key.startsWith('not:') ? key.slice(4) : `not:${key}`;
    const item = document.createElement('label');
    item.className = 'menu-check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = changedFilter.has(key);
    box.addEventListener('change', () => {
      if (key === 'never') {
        changedFilter.clear();
        if (box.checked) changedFilter.add('never');
      } else {
        changedFilter.delete('never');
        changedFilter.delete(opposite);
        if (box.checked) changedFilter.add(key);
        else changedFilter.delete(key);
      }
      const list = currentList();
      if (list) renderEmailTable(list);
    });
    const text = document.createElement('span');
    text.textContent = label;
    const badge = document.createElement('span');
    badge.className = 'list-count';
    badge.textContent = String(count);
    item.append(box, text, badge);
    parent.appendChild(item);
  };
  // One line per field: "changed" on the left, "not changed" on the right.
  changedFilterOptions.forEach(([key, label]) => {
    const row = Object.assign(document.createElement('div'), { className: 'changed-row' });
    addOption(key, label.replace(' changed', ''), counts[key] || 0, row);
    addOption(`not:${key}`, 'Not', emails.length - (counts[key] || 0), row);
    menu.appendChild(row);
  });
  menu.appendChild(Object.assign(document.createElement('div'), { className: 'menu-divider' }));
  addOption('never', 'Never changed', never);
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'menu-item';
  clear.textContent = 'Clear changed filter';
  clear.disabled = changedFilter.size === 0;
  clear.addEventListener('click', () => {
    changedFilter.clear();
    const list = currentList();
    if (list) renderEmailTable(list);
  });
  menu.appendChild(clear);
  const summary = byId('changedFilterSummary');
  const names = [...changedFilter].map((key) => {
    if (key === 'never') return 'Never changed';
    const field = key.replace('not:', '');
    const name = (changedFilterOptions.find(([k]) => k === field) || [field, field])[1].replace(' changed', '');
    return key.startsWith('not:') ? `not ${name}` : name;
  });
  summary.textContent = names.length === 0 ? 'Changed' : names.length <= 2 ? `Changed: ${names.join(', ')}` : `Changed: ${names.length} fields`;
  summary.classList.toggle('button-primary', names.length > 0);
}

function renderSelectionBar() {
  const count = selectedRecordIds.size;
  byId('selectionBar').hidden = !(count > 0 && datasetKey !== 'bad' && emailView === 'excel');
  byId('selectionCount').textContent = `${count} selected`;
}

const selectedRecords = (list) => emailsFor(list).filter((email) => selectedRecordIds.has(email.id));

byId('clearSelectionBtn').addEventListener('click', () => {
  selectedRecordIds.clear();
  const list = currentList();
  if (list) renderEmailTable(list);
});

// Hover details for an email in the table
const recordPeek = byId('recordPeek');
let peekTimer = null;
let peekPoint = { x: 0, y: 0 };
function hidePeek() {
  clearTimeout(peekTimer);
  peekTimer = null;
  recordPeek.hidden = true;
}
function placePeek() {
  const width = recordPeek.offsetWidth;
  const height = recordPeek.offsetHeight;
  let left = peekPoint.x + 16;
  let top = peekPoint.y + 16;
  if (left + width > window.innerWidth - 8) left = Math.max(8, peekPoint.x - width - 16);
  if (top + height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - height - 8);
  recordPeek.style.left = `${left}px`;
  recordPeek.style.top = `${top}px`;
}
function showPeek(email) {
  recordPeek.replaceChildren();
  const title = document.createElement('strong');
  title.className = 'peek-title';
  title.textContent = email.email;
  recordPeek.appendChild(title);
  const grid = document.createElement('dl');
  grid.className = 'peek-grid';
  const add = (label, value, secret) => {
    const text = String(value || '');
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = !text ? '—' : secret && !showSecrets ? '••••••••' : text;
    grid.append(dt, dd);
  };
  add('Password', email.password, true);
  add('Proxy', email.proxy);
  add('Proxy port', email.proxy_port);
  add('Backup email', email.backup_email);
  add('Authentication code', email.authontication_code, true);
  add('Backup code', email.backup_code, true);
  add('Created', email.created_at);
  add('Last edited', email.last_time_edited);
  const history = Array.isArray(email.change_history) ? email.change_history : [];
  add('Last changed field', email.the_last_update_key ? (fieldLabels[email.the_last_update_key] || email.the_last_update_key) : '');
  add('Times changed', history.length ? String(history.length) : 'Never');
  if (email.comments) add('Comments', email.comments);
  recordPeek.appendChild(grid);
  if (history.length > 0) {
    const heading = document.createElement('div');
    heading.className = 'peek-subtitle';
    heading.textContent = 'Recent changes';
    recordPeek.appendChild(heading);
    history.slice(-3).reverse().forEach((change) => {
      const line = document.createElement('div');
      line.className = 'peek-change';
      const secret = secretFields.has(change.field);
      const values = change.new_value !== undefined && (!secret || showSecrets)
        ? `: ${change.previous_value || '—'} → ${change.new_value || '—'}`
        : '';
      line.textContent = `${fieldLabels[change.field] || change.field}${values}${change.changed_at ? ` · ${change.changed_at}` : ''}`;
      recordPeek.appendChild(line);
    });
  }
  const hint = document.createElement('div');
  hint.className = 'peek-hint';
  hint.textContent = 'Click a cell to copy it.';
  recordPeek.appendChild(hint);
  recordPeek.hidden = false;
  placePeek();
}
function attachPeek(cell, email) {
  cell.addEventListener('mouseenter', (event) => {
    peekPoint = { x: event.clientX, y: event.clientY };
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => showPeek(email), 280);
  });
  cell.addEventListener('mousemove', (event) => {
    peekPoint = { x: event.clientX, y: event.clientY };
    if (!recordPeek.hidden) placePeek();
  });
  cell.addEventListener('mouseleave', hidePeek);
}
byId('emailTable').addEventListener('scroll', hidePeek);
window.addEventListener('blur', hidePeek);

// Sidebar: show only active (starred) sub lists
byId('activeOnlyBtn').addEventListener('click', () => {
  showActiveOnly = !showActiveOnly;
  byId('activeOnlyBtn').setAttribute('aria-pressed', String(showActiveOnly));
  byId('activeOnlyBtn').classList.toggle('is-on', showActiveOnly);
  renderListNav();
});

// ---- Bulk edit for the selected records ----
byId('bulkEditSelectedBtn').addEventListener('click', () => {
  const list = currentList();
  if (!list || datasetKey === 'bad') return;
  const count = selectedRecords(list).length;
  if (count === 0) return;
  resetEmailForm();
  ['updateRecordsForm', 'assignProxiesForm', 'removeRecordsForm', 'moveEmailForm'].forEach((id) => { byId(id).hidden = true; });
  byId('bulkEditText').textContent = `The new value is applied to the ${count} selected record${count === 1 ? '' : 's'}. Each change is saved in the record's history.`;
  byId('bulkEditValue').value = '';
  byId('bulkEditForm').hidden = false;
  byId('bulkEditField').focus();
});
byId('cancelBulkEditBtn').addEventListener('click', () => { byId('bulkEditForm').hidden = true; });
byId('bulkEditForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const list = currentList();
  if (!list || datasetKey === 'bad') return;
  const records = selectedRecords(list);
  if (records.length === 0) return;
  const field = byId('bulkEditField').value;
  const raw = byId('bulkEditValue').value.trim();
  let value = raw;
  if (field === 'authontication_code') value = dataUtils.normalizeAuthCode(raw);
  else if (field === 'backup_email') {
    value = dataUtils.normalizeBackupEmail(raw);
    if (raw && !value) {
      setStatus('That is not a valid email address for the backup email.', true);
      return;
    }
  } else if (field === 'proxy_port') value = dataUtils.normalizeProxyPort(raw);
  else if (field === 'password' && !raw) {
    setStatus('The password cannot be empty.', true);
    return;
  }
  const editedAt = now();
  let changed = 0;
  records.forEach((record) => {
    if (String(record[field] || '') === value) return;
    dataUtils.appendEmailChangeHistory(record, field, record[field], editedAt, value);
    record[field] = value;
    record.the_last_update_key = field;
    record.last_time_edited = editedAt;
    changed += 1;
  });
  if (changed > 0) updateListMetadata(list);
  byId('bulkEditForm').hidden = true;
  render();
  setStatus(`${fieldLabels[field]} updated on ${changed} record${changed === 1 ? '' : 's'}${changed < records.length ? ` (${records.length - changed} already had that value)` : ''}.`);
});

byId('bulkDeleteSelectedBtn').addEventListener('click', async () => {
  const list = currentList();
  if (!list || datasetKey === 'bad') return;
  const records = selectedRecords(list);
  if (records.length === 0) return;
  if (!badPersistenceReady) {
    setStatus('Cannot delete: data/badRecords.json could not be loaded, so these records would be lost. Fix or remove that file and restart.', true);
    return;
  }
  const confirmed = await askConfirm({
    title: `Move ${records.length} record${records.length === 1 ? '' : 's'} to Bad Records?`,
    message: `The ${records.length} selected record${records.length === 1 ? '' : 's'} will be removed from "${list.name}" and kept in Bad Records, where you can restore them.`,
    confirmLabel: 'Move to Bad Records',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  moveRecordsToBad(list, records);
  const ids = new Set(records.map((record) => record.id));
  list.data.email_list = emailsFor(list).filter((record) => !ids.has(record.id));
  selectedRecordIds.clear();
  updateListMetadata(list);
  render();
  setStatus(`Moved ${records.length} record${records.length === 1 ? '' : 's'} to Bad Records.`);
});

// ---- Move emails to another sub list (one email or the selected ones) ----
let movingEmailIds = [];
const tagKey = (list) => String(list.tag || '').trim().toLowerCase();
const tagLabel = (list) => String(list.tag || '').trim() || 'Untagged';

function startMoveEmails(emails) {
  const source = currentList();
  if (!source || datasetKey === 'bad' || emails.length === 0) return;
  const targets = mainData.all_sub_lists.filter((list) => list !== source);
  if (targets.length === 0) {
    setStatus('Create another sub list first, then you can move emails to it.', true);
    return;
  }
  const select = byId('moveEmailTarget');
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Choose a sub list…';
  select.appendChild(placeholder);
  const groups = new Map();
  targets.forEach((list) => {
    const key = tagKey(list);
    if (!groups.has(key)) groups.set(key, { label: tagLabel(list), lists: [] });
    groups.get(key).lists.push(list);
  });
  [...groups.entries()]
    .sort(([a], [b]) => (a === tagKey(source) ? -1 : b === tagKey(source) ? 1 : 0))
    .forEach(([key, group]) => {
      const optgroup = document.createElement('optgroup');
      optgroup.label = key === tagKey(source) ? `${group.label} (same tag)` : group.label;
      group.lists.forEach((list) => {
        const option = document.createElement('option');
        option.value = list.id;
        option.textContent = `${list.name} (${emailsFor(list).length})`;
        optgroup.appendChild(option);
      });
      select.appendChild(optgroup);
    });
  movingEmailIds = emails.map((email) => email.id);
  byId('moveEmailText').textContent = emails.length === 1
    ? `Move ${emails[0].email} out of "${source.name}" (${tagLabel(source)}).`
    : `Move the ${emails.length} selected emails out of "${source.name}" (${tagLabel(source)}).`;
  byId('moveEmailTagNote').textContent = '';
  resetEmailForm();
  ['updateRecordsForm', 'assignProxiesForm', 'removeRecordsForm', 'bulkEditForm'].forEach((id) => { byId(id).hidden = true; });
  byId('moveEmailForm').hidden = false;
  select.focus();
}
const startMoveEmail = (email) => startMoveEmails([email]);
byId('bulkMoveSelectedBtn').addEventListener('click', () => {
  const list = currentList();
  if (list) startMoveEmails(selectedRecords(list));
});

byId('moveEmailTarget').addEventListener('change', () => {
  const source = currentList();
  const target = mainData.all_sub_lists.find((list) => list.id === byId('moveEmailTarget').value);
  byId('moveEmailTagNote').textContent = source && target && tagKey(source) !== tagKey(target)
    ? `"${target.name}" is in a different tag (${tagLabel(target)}). You will be asked to confirm.`
    : '';
});

async function moveEmailToList(event) {
  event.preventDefault();
  const source = currentList();
  if (!source || datasetKey === 'bad') return;
  const target = mainData.all_sub_lists.find((list) => list.id === byId('moveEmailTarget').value);
  const wanted = new Set(movingEmailIds);
  const records = emailsFor(source).filter((record) => wanted.has(record.id));
  if (records.length === 0) return;
  if (!target) {
    setStatus('Choose the sub list to move the email to.', true);
    return;
  }
  const existing = new Set(emailsFor(target).map((record) => String(record.email).trim().toLowerCase()));
  const movable = records.filter((record) => !existing.has(String(record.email).trim().toLowerCase()));
  const skipped = records.length - movable.length;
  if (movable.length === 0) {
    setStatus(records.length === 1
      ? `${records[0].email} already exists in "${target.name}", so it was not moved.`
      : `All ${records.length} emails already exist in "${target.name}", so nothing was moved.`, true);
    return;
  }
  if (tagKey(source) !== tagKey(target)) {
    const subject = movable.length === 1 ? movable[0].email : `${movable.length} emails`;
    const confirmed = await askConfirm({
      title: 'Different tag',
      message: `"${source.name}" is in the tag "${tagLabel(source)}", but "${target.name}" is in the tag "${tagLabel(target)}". `
        + `${subject} will leave the current tag and join the other one. Press OK to move ${movable.length === 1 ? 'it' : 'them'} anyway.`,
      confirmLabel: 'OK',
      kind: 'danger'
    });
    if (!confirmed) return;
  }
  const moving = new Set(movable.map((record) => record.id));
  source.data.email_list = emailsFor(source).filter((record) => !moving.has(record.id));
  movable.forEach((record) => { record.tag = target.tag; });
  target.data.email_list = emailsFor(target).concat(movable);
  movable.forEach((record) => selectedRecordIds.delete(record.id));
  updateListMetadata(source);
  updateListMetadata(target);
  movingEmailIds = [];
  byId('moveEmailForm').hidden = true;
  render();
  setStatus(`Moved ${movable.length === 1 ? movable[0].email : `${movable.length} emails`} to "${target.name}"${skipped ? ` (${skipped} skipped: already in that list)` : ''}.`);
}

byId('moveEmailForm').addEventListener('submit', moveEmailToList);
byId('cancelMoveEmailBtn').addEventListener('click', () => {
  movingEmailIds = [];
  byId('moveEmailForm').hidden = true;
});

// ---- Insights: good vs bad records trend ----
// The history is rebuilt from timestamps already on the records, so no extra data is stored:
//  - good records: counted from their created_at day until the day they moved to Bad Records
//  - bad records: counted from the day they moved (moved_to_bad_at; older bad records fall back to their list's last edit date)
let trendMetric = 'change';
let trendCurve = true;
let trendRange = 30;
const trendColors = { good: 'var(--ok)', bad: 'var(--danger)' };

function trendDay(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value || ''));
  return match ? match[1] : '';
}
const dayToTime = (day) => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
const timeToDay = (time) => new Date(time).toISOString().slice(0, 10);

const trendCreatedDay = (record, list) => trendDay(record.created_at) || trendDay(record.last_time_edited) || trendDay(list.created_date) || now().slice(0, 10);

function trendMovedDay(record, list) {
  const created = trendCreatedDay(record, list);
  const moved = trendDay(record.moved_to_bad_at) || trendDay(list.last_edit_date) || created;
  return moved < created ? created : moved;
}

// The chart is rebuilt from the records that still exist, so a record that leaves Bad Records (deleted for
// good, or restored to Main) would rewrite the past. A small event keeps its part of the history; the events
// are saved in badRecords.json (trend_events).
function logTrendExit(type, records, list) {
  if (!Array.isArray(badData.trend_events)) badData.trend_events = [];
  const at = now().slice(0, 10);
  records.forEach((record) => {
    const created = trendCreatedDay(record, list);
    const moved = trendMovedDay(record, list);
    badData.trend_events.push({ type, created, moved, at: at < moved ? moved : at });
  });
}

function buildTrendSeries() {
  const today = now().slice(0, 10);
  const deltas = new Map(); // day -> { good, bad }
  const bump = (day, good, bad) => {
    const entry = deltas.get(day) || { good: 0, bad: 0 };
    entry.good += good;
    entry.bad += bad;
    deltas.set(day, entry);
  };
  const createdDay = (record, list) => trendCreatedDay(record, list);
  mainData.all_sub_lists.forEach((list) => emailsFor(list).forEach((record) => bump(createdDay(record, list), 1, 0)));
  badData.all_sub_lists.forEach((list) => emailsFor(list).forEach((record) => {
    const created = createdDay(record, list);
    const moved = trendMovedDay(record, list);
    bump(created, 1, 0);
    bump(moved, -1, 1);
  }));
  (Array.isArray(badData.trend_events) ? badData.trend_events : []).forEach((event) => {
    const [created, moved, at] = [event && event.created, event && event.moved, event && event.at].map(trendDay);
    if (!created || !moved || !at) return;
    if (event.type === 'deleted') {
      // Counted as good, then bad, exactly as before; the bad count drops on the day it was deleted.
      bump(created, 1, 0);
      bump(moved, -1, 1);
      bump(at, 0, -1);
    } else if (event.type === 'restored') {
      // Main counts it as good from its creation day; the bad period it spent in Bad Records is put back.
      bump(moved, -1, 1);
      bump(at, 1, -1);
    }
  });
  if (deltas.size === 0) return { days: [], good: [], bad: [], goodChange: [], badChange: [] };

  const first = [...deltas.keys()].sort()[0];
  const days = [];
  const good = [];
  const bad = [];
  const goodChange = [];
  const badChange = [];
  let goodTotal = 0;
  let badTotal = 0;
  for (let time = dayToTime(first); time <= dayToTime(today) && days.length < 4000; time += 86400000) {
    const day = timeToDay(time);
    const entry = deltas.get(day) || { good: 0, bad: 0 };
    goodTotal += entry.good;
    badTotal += entry.bad;
    days.push(day);
    good.push(goodTotal);
    bad.push(badTotal);
    goodChange.push(entry.good);
    badChange.push(entry.bad);
  }
  return { days, good, bad, goodChange, badChange };
}

function niceTicks(min, max, count = 5) {
  if (max === min) max = min + 1;
  const raw = (max - min) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / magnitude;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * magnitude;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let value = lo; value <= hi + step / 2; value += step) ticks.push(Math.round(value * 1e6) / 1e6);
  return ticks;
}

// Smooth curve that never overshoots the data points (monotone cubic).
function smoothPath(points) {
  const n = points.length;
  if (n < 2) return '';
  const slope = [];
  for (let i = 0; i < n - 1; i += 1) slope.push((points[i + 1].y - points[i].y) / (points[i + 1].x - points[i].x));
  const tangent = new Array(n);
  tangent[0] = slope[0];
  tangent[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) tangent[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  for (let i = 0; i < n - 1; i += 1) {
    if (slope[i] === 0) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
    } else {
      const a = tangent[i] / slope[i];
      const b = tangent[i + 1] / slope[i];
      const h = a * a + b * b;
      if (h > 9) {
        const k = 3 / Math.sqrt(h);
        tangent[i] = k * a * slope[i];
        tangent[i + 1] = k * b * slope[i];
      }
    }
  }
  let path = `M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const dx = (points[i + 1].x - points[i].x) / 3;
    path += ` C${(points[i].x + dx).toFixed(1)},${(points[i].y + tangent[i] * dx).toFixed(1)}`
      + ` ${(points[i + 1].x - dx).toFixed(1)},${(points[i + 1].y - tangent[i + 1] * dx).toFixed(1)}`
      + ` ${points[i + 1].x.toFixed(1)},${points[i + 1].y.toFixed(1)}`;
  }
  return path;
}

function svgEl(name, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  Object.keys(attrs || {}).forEach((key) => node.setAttribute(key, String(attrs[key])));
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderInsightsChart() {
  byId('trendTotalBtn').classList.toggle('button-primary', trendMetric === 'total');
  byId('trendChangeBtn').classList.toggle('button-primary', trendMetric === 'change');
  byId('trendCurveBtn').classList.toggle('button-primary', trendCurve);
  byId('trendLineBtn').classList.toggle('button-primary', !trendCurve);
  document.querySelectorAll('[data-trend-range]').forEach((button) => {
    button.classList.toggle('button-primary', Number(button.dataset.trendRange) === trendRange);
  });

  const host = byId('trendChart');
  host.replaceChildren();
  const series = buildTrendSeries();
  const total = series.days.length;
  const start = trendRange > 0 ? Math.max(0, total - trendRange) : 0;
  const days = series.days.slice(start);
  if (days.length < 2) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = total === 0
      ? 'No email records yet. The chart appears once you add records.'
      : 'Not enough history yet. The chart needs records from at least two different days.';
    host.appendChild(empty);
    byId('trendSummary').textContent = '';
    return;
  }
  const isChange = trendMetric === 'change';
  const goodValues = (isChange ? series.goodChange : series.good).slice(start);
  const badValues = (isChange ? series.badChange : series.bad).slice(start);

  const W = 800;
  const H = 300;
  const margin = { left: 46, right: 16, top: 14, bottom: 30 };
  const plotW = W - margin.left - margin.right;
  const plotH = H - margin.top - margin.bottom;
  const all = goodValues.concat(badValues);
  const ticks = niceTicks(isChange ? Math.min(0, ...all) : 0, Math.max(isChange ? 0 : 1, ...all));
  const yMin = ticks[0];
  const yMax = ticks[ticks.length - 1];
  const x = (index) => margin.left + (index / (days.length - 1)) * plotW;
  const y = (value) => margin.top + (1 - (value - yMin) / (yMax - yMin)) * plotH;

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-svg', role: 'img',
    'aria-label': `${isChange ? 'Daily change' : 'Total'} of good and bad email records from ${days[0]} to ${days[days.length - 1]}` });
  ticks.forEach((tick) => {
    svg.appendChild(svgEl('line', { x1: margin.left, x2: W - margin.right, y1: y(tick), y2: y(tick), class: tick === 0 && isChange ? 'trend-zero' : 'trend-grid' }));
    svg.appendChild(svgEl('text', { x: margin.left - 8, y: y(tick) + 4, class: 'trend-axis', 'text-anchor': 'end' }, String(tick)));
  });
  const labelCount = Math.min(6, days.length);
  const long = dayToTime(days[days.length - 1]) - dayToTime(days[0]) > 300 * 86400000;
  for (let i = 0; i < labelCount; i += 1) {
    const index = Math.round((i / (labelCount - 1)) * (days.length - 1));
    svg.appendChild(svgEl('text', { x: x(index), y: H - 8, class: 'trend-axis', 'text-anchor': i === 0 ? 'start' : i === labelCount - 1 ? 'end' : 'middle' }, long ? days[index] : days[index].slice(5)));
  }

  const drawLine = (values, color) => {
    const points = values.map((value, index) => ({ x: x(index), y: y(value) }));
    const d = trendCurve ? smoothPath(points) : points.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    svg.appendChild(svgEl('path', { d, class: 'trend-line', style: `stroke:${color}` }));
    if (days.length <= 45) points.forEach((p) => svg.appendChild(svgEl('circle', { cx: p.x, cy: p.y, r: 2.6, style: `fill:${color}` })));
  };
  drawLine(badValues, trendColors.bad);
  drawLine(goodValues, trendColors.good);

  const cursor = svgEl('line', { y1: margin.top, y2: margin.top + plotH, class: 'trend-cursor', visibility: 'hidden' });
  const dotGood = svgEl('circle', { r: 4.5, class: 'trend-dot', style: `fill:${trendColors.good}`, visibility: 'hidden' });
  const dotBad = svgEl('circle', { r: 4.5, class: 'trend-dot', style: `fill:${trendColors.bad}`, visibility: 'hidden' });
  const overlay = svgEl('rect', { x: margin.left, y: margin.top, width: plotW, height: plotH, fill: 'transparent' });
  svg.append(cursor, dotGood, dotBad, overlay);

  const tip = document.createElement('div');
  tip.className = 'trend-tooltip';
  tip.hidden = true;
  const sign = (value) => (isChange && value > 0 ? `+${value}` : String(value));
  overlay.addEventListener('mousemove', (event) => {
    const box = svg.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * W;
    const index = Math.max(0, Math.min(days.length - 1, Math.round(((px - margin.left) / plotW) * (days.length - 1))));
    cursor.setAttribute('x1', x(index));
    cursor.setAttribute('x2', x(index));
    dotGood.setAttribute('cx', x(index));
    dotGood.setAttribute('cy', y(goodValues[index]));
    dotBad.setAttribute('cx', x(index));
    dotBad.setAttribute('cy', y(badValues[index]));
    [cursor, dotGood, dotBad].forEach((node) => node.setAttribute('visibility', 'visible'));
    tip.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = days[index];
    const goodRow = document.createElement('span');
    goodRow.textContent = `Good: ${sign(goodValues[index])}`;
    goodRow.className = 'trend-tip-good';
    const badRow = document.createElement('span');
    badRow.textContent = `Bad: ${sign(badValues[index])}`;
    badRow.className = 'trend-tip-bad';
    tip.append(title, goodRow, badRow);
    tip.hidden = false;
    const left = (x(index) / W) * box.width;
    tip.style.left = `${left}px`;
    tip.style.transform = left > box.width * 0.7 ? 'translateX(calc(-100% - 12px))' : 'translateX(12px)';
  });
  overlay.addEventListener('mouseleave', () => {
    tip.hidden = true;
    [cursor, dotGood, dotBad].forEach((node) => node.setAttribute('visibility', 'hidden'));
  });
  host.append(svg, tip);

  // Summary for the visible range
  const before = (series.good[start - 1] === undefined ? 0 : series.good[start - 1]);
  const beforeBad = (series.bad[start - 1] === undefined ? 0 : series.bad[start - 1]);
  const nowGood = series.good[total - 1];
  const nowBad = series.bad[total - 1];
  const delta = (value) => (value > 0 ? `+${value}` : String(value));
  byId('trendSummary').textContent = `Now: ${nowGood} good, ${nowBad} bad records. Over these ${days.length} days: good ${delta(nowGood - before)}, bad ${delta(nowBad - beforeBad)}.`;
}

byId('trendTotalBtn').addEventListener('click', () => { trendMetric = 'total'; renderInsightsChart(); });
byId('trendChangeBtn').addEventListener('click', () => { trendMetric = 'change'; renderInsightsChart(); });
byId('trendCurveBtn').addEventListener('click', () => { trendCurve = true; renderInsightsChart(); });
byId('trendLineBtn').addEventListener('click', () => { trendCurve = false; renderInsightsChart(); });
document.querySelectorAll('[data-trend-range]').forEach((button) => {
  button.addEventListener('click', () => {
    trendRange = Number(button.dataset.trendRange);
    renderInsightsChart();
  });
});

async function removeRecordsFromList(event) {
  event.preventDefault();
  const list = currentList();
  if (!list || datasetKey === 'bad') return;
  if (!badPersistenceReady) {
    setStatus('Cannot move records: data/badRecords.json could not be loaded, so they would be lost. Fix or remove that file and restart.', true);
    return;
  }

  // Only the email column is read, so "email", "email;password" and full rows all work.
  const pastedEmails = dataUtils.extractEmailsForRemoval(byId('removeRecordsRows').value);
  if (pastedEmails.length === 0) {
    setStatus('Paste at least one valid email address to remove.', true);
    return;
  }

  const wanted = new Set(pastedEmails);
  const normalizeEmail = (record) => String(record.email || '').trim().toLowerCase();
  const currentEmails = emailsFor(list);
  const toRemove = currentEmails.filter((record) => wanted.has(normalizeEmail(record)));
  if (toRemove.length === 0) {
    setStatus(`None of the ${pastedEmails.length} pasted email${pastedEmails.length === 1 ? '' : 's'} were found in "${list.name}".`, true);
    return;
  }
  const found = new Set(toRemove.map(normalizeEmail));
  const notFound = pastedEmails.filter((email) => !found.has(email));

  const confirmed = await askConfirm({
    title: 'Move matched records to Bad Records?',
    message: `${toRemove.length} record${toRemove.length === 1 ? '' : 's'} in "${list.name}" match the ${pastedEmails.length} unique email${pastedEmails.length === 1 ? '' : 's'} you pasted and will be moved to Bad Records.`
      + (notFound.length ? ` ${notFound.length} pasted email${notFound.length === 1 ? ' was' : 's were'} not found in this list and will be ignored.` : ''),
    confirmLabel: 'Move to Bad Records',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;

  moveRecordsToBad(list, toRemove);
  const removedIds = new Set(toRemove.map((record) => record.id));
  list.data.email_list = currentEmails.filter((record) => !removedIds.has(record.id));
  updateListMetadata(list);
  byId('removeRecordsForm').reset();
  byId('removeRecordsForm').hidden = true;
  render();
  setStatus(`Moved ${toRemove.length} record${toRemove.length === 1 ? '' : 's'} to Bad Records${notFound.length ? ` (${notFound.length} not found)` : ''}.`);
}

// ---- Workflow (drafts, board, daily action log) ----
// Drafts live in data.json under "workflow_drafts". A list's "id" is not saved to disk, so drafts point at
// lists through a stable "workflow_id" that is added to the list the first time the Workflow page sees it.
const workflowColumns = [
  { key: 'queue', label: 'Pre Action Queue', short: 'Queue', hint: 'Sub lists you are going to work on.' },
  { key: 'working', label: 'Working On', short: 'Working', hint: 'Click a sub list to draft notes and log actions.' },
  { key: 'done', label: 'Done Action', short: 'Done', hint: 'Sub lists you have finished.' }
];
let workflowDraftId = null;
let workflowSelectedKey = null;
let workflowDrag = null;
let workflowSourceFilter = '';
const workflowCollapsedTags = new Set();

const todayDate = () => now().slice(0, 10);

function normalizeWorkflowActions(actions) {
  return (Array.isArray(actions) ? actions : [])
    .map((item) => (item && typeof item === 'object'
      ? { group: String(item.group || ''), action: String(item.action || '').trim() }
      : null))
    .filter((item) => item && item.action);
}

function normalizeWorkflowDrafts(drafts) {
  if (!Array.isArray(drafts)) return [];
  const usedIds = new Set();
  return drafts.filter((draft) => draft && typeof draft === 'object').map((draft) => {
    const keys = new Set();
    const items = [];
    (Array.isArray(draft.items) ? draft.items : []).forEach((item) => {
      if (!item || typeof item !== 'object' || !item.list_id || keys.has(String(item.list_id))) return;
      keys.add(String(item.list_id));
      items.push({
        list_id: String(item.list_id),
        list_name: String(item.list_name || ''),
        list_tag: String(item.list_tag || ''),
        column: workflowColumns.some((column) => column.key === item.column) ? item.column : 'queue'
      });
    });
    const entries = {};
    if (draft.entries && typeof draft.entries === 'object') {
      Object.keys(draft.entries).forEach((key) => {
        const entry = draft.entries[key];
        if (!entry || typeof entry !== 'object') return;
        entries[key] = {
          notes: String(entry.notes || ''),
          selected: normalizeWorkflowActions(entry.selected),
          logs: (Array.isArray(entry.logs) ? entry.logs : []).filter((log) => log && typeof log === 'object').map((log) => ({
            date: String(log.date || ''),
            saved_at: String(log.saved_at || ''),
            notes: String(log.notes || ''),
            actions: normalizeWorkflowActions(log.actions)
          }))
        };
      });
    }
    let id = String(draft.id || makeId());
    if (usedIds.has(id)) id = makeId();
    usedIds.add(id);
    const created = String(draft.created_at || now());
    return {
      id,
      name: String(draft.name || 'Untitled workflow'),
      created_at: created,
      updated_at: String(draft.updated_at || created),
      items,
      entries
    };
  });
}

function workflowDrafts() {
  if (!Array.isArray(mainData.workflow_drafts)) mainData.workflow_drafts = [];
  return mainData.workflow_drafts;
}
const currentDraft = () => workflowDrafts().find((draft) => draft.id === workflowDraftId) || null;
function listWorkflowKey(list) {
  if (!list.workflow_id) list.workflow_id = makeId();
  return list.workflow_id;
}
const findListByKey = (key) => mainData.all_sub_lists.find((list) => list.workflow_id === key) || null;
function workflowEntry(draft, key) {
  if (!draft.entries[key]) draft.entries[key] = { notes: '', selected: [], logs: [] };
  return draft.entries[key];
}
function touchDraft(draft) {
  draft.updated_at = now();
  scheduleAutosave();
}
const formatDraftDate = (value) => String(value || '').slice(0, 16);

function wfEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function wfButton(label, className, onClick, title) {
  const button = wfEl('button', className, label);
  button.type = 'button';
  if (title) {
    button.title = title;
    button.setAttribute('aria-label', title);
  }
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick(event);
  });
  return button;
}

async function createWorkflowDraft() {
  const name = await askText({
    title: 'New workflow draft',
    message: 'Give it a name. The creation date is saved with it so you can come back to it later.',
    inputLabel: 'Draft name',
    inputValue: `Workflow ${todayDate()}`,
    confirmLabel: 'Create draft'
  });
  if (name === null) return;
  const stamp = now();
  const draft = {
    id: makeId(),
    name: name.trim() || `Workflow ${todayDate()}`,
    created_at: stamp,
    updated_at: stamp,
    items: [],
    entries: {}
  };
  workflowDrafts().unshift(draft);
  workflowDraftId = draft.id;
  workflowSelectedKey = null;
  render();
  setStatus(`Created workflow draft "${draft.name}".`);
}

async function renameWorkflowDraft(draft) {
  const name = await askText({
    title: 'Rename workflow draft',
    inputLabel: 'Draft name',
    inputValue: draft.name,
    confirmLabel: 'Save name'
  });
  if (name === null || !name.trim()) return;
  draft.name = name.trim();
  touchDraft(draft);
  render();
}

async function deleteWorkflowDraft(draft) {
  const confirmed = await askConfirm({
    title: 'Delete this workflow draft?',
    message: `"${draft.name}" and all notes and action logs saved inside it will be removed. Your sub lists are not affected.`,
    confirmLabel: 'Delete draft',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  mainData.workflow_drafts = workflowDrafts().filter((item) => item.id !== draft.id);
  workflowDraftId = null;
  workflowSelectedKey = null;
  render();
  setStatus(`Deleted workflow draft "${draft.name}".`);
}

// Puts a sub list into a column; beforeKey inserts it ahead of that card.
function workflowPlace(draft, key, columnKey, beforeKey) {
  let item = draft.items.find((entry) => entry.list_id === key);
  if (!item) {
    const list = findListByKey(key);
    if (!list) return;
    item = { list_id: key, list_name: list.name, list_tag: list.tag, column: columnKey };
  } else {
    draft.items = draft.items.filter((entry) => entry !== item);
  }
  item.column = columnKey;
  const at = beforeKey && beforeKey !== key ? draft.items.findIndex((entry) => entry.list_id === beforeKey) : -1;
  if (at >= 0) draft.items.splice(at, 0, item);
  else draft.items.push(item);
  touchDraft(draft);
  render();
}

function workflowStep(draft, key, delta) {
  const item = draft.items.find((entry) => entry.list_id === key);
  if (!item) return;
  const index = workflowColumns.findIndex((column) => column.key === item.column) + delta;
  if (index < 0 || index >= workflowColumns.length) return;
  workflowPlace(draft, key, workflowColumns[index].key, null);
}

function workflowRemove(draft, key) {
  draft.items = draft.items.filter((entry) => entry.list_id !== key);
  if (workflowSelectedKey === key) workflowSelectedKey = null;
  touchDraft(draft);
  render();
}

function renderWorkflow() {
  const root = byId('workflowView');
  root.replaceChildren();
  mainData.all_sub_lists.forEach(listWorkflowKey);
  const drafts = workflowDrafts();
  if (!drafts.some((draft) => draft.id === workflowDraftId)) {
    workflowDraftId = drafts.length ? drafts[0].id : null;
    workflowSelectedKey = null;
  }
  const draft = currentDraft();

  // Drafts bar
  const bar = wfEl('section', 'panel wf-drafts');
  const heading = wfEl('div', 'panel-heading');
  const headingText = wfEl('div');
  headingText.append(
    wfEl('h2', '', 'Workflow drafts'),
    wfEl('p', 'panel-hint', 'Every draft keeps its name and date, so you can reopen it any day to check what you did.')
  );
  heading.append(headingText, wfButton('＋ Create new workflow draft', 'button button-primary', createWorkflowDraft));
  bar.appendChild(heading);
  if (drafts.length === 0) {
    const empty = wfEl('div', 'empty-state');
    empty.append(wfEl('strong', '', 'No workflow drafts yet'), wfEl('span', '', 'Create a draft, pick the sub lists you will work on and move them through the three columns.'));
    bar.appendChild(empty);
    root.appendChild(bar);
    return;
  }
  const strip = wfEl('div', 'wf-draft-strip');
  drafts.forEach((item) => {
    const chip = wfEl('button', `wf-draft-chip${item.id === workflowDraftId ? ' active' : ''}`);
    chip.type = 'button';
    chip.append(
      wfEl('span', 'wf-draft-name', item.name),
      wfEl('span', 'wf-draft-meta', `Created ${formatDraftDate(item.created_at)}`),
      wfEl('span', 'wf-draft-meta', `${item.items.length} sub list${item.items.length === 1 ? '' : 's'}`)
    );
    chip.addEventListener('click', () => {
      workflowDraftId = item.id;
      workflowSelectedKey = null;
      render();
    });
    strip.appendChild(chip);
  });
  bar.appendChild(strip);
  root.appendChild(bar);

  // Selected draft header
  const header = wfEl('div', 'panel-heading');
  const title = wfEl('div');
  title.append(
    wfEl('h2', '', draft.name),
    wfEl('p', 'panel-hint', `Created ${formatDraftDate(draft.created_at)} · last changed ${formatDraftDate(draft.updated_at)}`)
  );
  const headerActions = wfEl('div', 'list-details-actions');
  headerActions.append(
    wfButton('Rename', 'button button-quiet', () => renameWorkflowDraft(draft)),
    wfButton('Delete draft', 'button button-quiet button-danger', () => deleteWorkflowDraft(draft))
  );
  header.append(title, headerActions);
  root.appendChild(header);

  // Source panel + board
  const layout = wfEl('div', 'wf-layout');
  layout.append(buildWorkflowSource(draft), buildWorkflowBoard(draft));
  root.appendChild(layout);
  root.appendChild(buildWorkflowDetail(draft));
}

function buildWorkflowSource(draft) {
  const panel = wfEl('section', 'panel wf-source');
  const heading = wfEl('div', 'panel-heading');
  const text = wfEl('div');
  text.append(wfEl('h2', '', 'Sub lists'), wfEl('p', 'panel-hint', 'Drag a sub list into a column, or press ＋ to add it to the queue.'));
  heading.appendChild(text);
  const search = wfEl('input', 'list-search');
  search.type = 'search';
  search.placeholder = 'Filter sub lists or tags…';
  search.setAttribute('aria-label', 'Filter sub lists');
  search.value = workflowSourceFilter;
  const container = wfEl('div', 'wf-source-list');
  search.addEventListener('input', () => {
    workflowSourceFilter = search.value;
    fillWorkflowSource(container, draft);
  });
  panel.append(heading, search, container);
  fillWorkflowSource(container, draft);
  return panel;
}

function fillWorkflowSource(container, draft) {
  container.replaceChildren();
  const filter = workflowSourceFilter.trim().toLowerCase();
  const groups = new Map();
  mainData.all_sub_lists.forEach((list) => {
    const tag = list.tag.trim() || 'Untagged';
    if (filter && !list.name.toLowerCase().includes(filter) && !tag.toLowerCase().includes(filter)) return;
    if (!groups.has(tag)) groups.set(tag, []);
    groups.get(tag).push(list);
  });
  if (groups.size === 0) {
    container.appendChild(wfEl('div', 'wf-empty', mainData.all_sub_lists.length ? 'No sub lists match the filter.' : 'No sub lists yet. Create lists in Main first.'));
    return;
  }
  groups.forEach((lists, tag) => {
    const details = wfEl('details', 'wf-tag-group');
    details.open = Boolean(filter) || !workflowCollapsedTags.has(tag);
    details.addEventListener('toggle', () => {
      if (filter) return;
      if (details.open) workflowCollapsedTags.delete(tag);
      else workflowCollapsedTags.add(tag);
    });
    details.appendChild(wfEl('summary', '', `${tag} (${lists.length})`));
    lists.forEach((list) => {
      const key = listWorkflowKey(list);
      const placed = draft.items.find((entry) => entry.list_id === key);
      const chip = wfEl('div', `wf-chip${placed ? ' in-draft' : ''}`);
      chip.append(wfEl('span', 'wf-chip-name', list.name), wfEl('span', 'list-count', String(emailsFor(list).length)));
      chip.title = list.name;
      if (placed) {
        chip.appendChild(wfEl('span', 'wf-badge wf-badge-info', workflowColumns.find((column) => column.key === placed.column).short));
      } else {
        chip.draggable = true;
        chip.addEventListener('dragstart', (event) => {
          workflowDrag = { key };
          chip.classList.add('dragging');
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', key);
        });
        chip.addEventListener('dragend', endWorkflowDrag);
        chip.appendChild(wfButton('＋', 'button button-quiet icon-btn', () => workflowPlace(draft, key, 'queue', null), `Add ${list.name} to the queue`));
      }
      details.appendChild(chip);
    });
    container.appendChild(details);
  });
}

function endWorkflowDrag() {
  workflowDrag = null;
  document.querySelectorAll('.wf-col.drop-active, .dragging').forEach((node) => node.classList.remove('drop-active', 'dragging'));
}

function buildWorkflowBoard(draft) {
  const board = wfEl('div', 'wf-board');
  const today = todayDate();
  workflowColumns.forEach((column, columnIndex) => {
    const section = wfEl('section', 'wf-col');
    const items = draft.items.filter((item) => item.column === column.key);
    const head = wfEl('div', 'wf-col-head');
    head.append(wfEl('h3', '', column.label), wfEl('span', 'list-count', String(items.length)));
    section.append(head, wfEl('p', 'wf-col-hint', column.hint));
    const body = wfEl('div', 'wf-col-body');
    if (items.length === 0) body.appendChild(wfEl('div', 'wf-empty', 'Drop a sub list here'));

    items.forEach((item) => {
      const list = findListByKey(item.list_id);
      const entry = draft.entries[item.list_id];
      const card = wfEl('div', `wf-card${item.list_id === workflowSelectedKey ? ' selected' : ''}`);
      card.draggable = true;
      card.tabIndex = 0;
      const handle = wfEl('span', 'drag-handle', '⠿');
      const textBox = wfEl('div', 'wf-card-body');
      const name = list ? list.name : (item.list_name || 'Missing list');
      const tag = list ? list.tag : item.list_tag;
      textBox.append(
        wfEl('span', 'wf-card-name', name),
        wfEl('span', 'wf-card-meta', `${tag.trim() || 'Untagged'}${list ? ` · ${emailsFor(list).length} records` : ''}`)
      );
      if (!list) textBox.appendChild(wfEl('span', 'wf-badge wf-badge-warn', 'Not in Main'));
      else if (entry && entry.logs.some((log) => log.date === today)) textBox.appendChild(wfEl('span', 'wf-badge', '✓ Logged today'));
      const tools = wfEl('div', 'wf-card-tools');
      const back = wfButton('◂', 'action-remove', () => workflowStep(draft, item.list_id, -1), 'Move to the previous column');
      const forward = wfButton('▸', 'action-remove', () => workflowStep(draft, item.list_id, 1), 'Move to the next column');
      back.disabled = columnIndex === 0;
      forward.disabled = columnIndex === workflowColumns.length - 1;
      tools.append(back, forward, wfButton('×', 'action-remove', () => workflowRemove(draft, item.list_id), 'Remove from this draft'));
      card.append(handle, textBox, tools);

      card.addEventListener('click', () => {
        workflowSelectedKey = item.list_id;
        render();
        const detail = byId('wfDetail');
        if (detail) detail.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
      card.addEventListener('keydown', (event) => {
        if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          card.click();
        }
      });
      card.addEventListener('dragstart', (event) => {
        workflowDrag = { key: item.list_id };
        card.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', item.list_id);
      });
      card.addEventListener('dragend', endWorkflowDrag);
      card.addEventListener('dragover', (event) => {
        if (workflowDrag) event.preventDefault();
      });
      card.addEventListener('drop', (event) => {
        if (!workflowDrag) return;
        event.preventDefault();
        event.stopPropagation();
        workflowPlace(draft, workflowDrag.key, column.key, item.list_id);
      });
      body.appendChild(card);
    });

    section.appendChild(body);
    section.addEventListener('dragover', (event) => {
      if (!workflowDrag) return;
      event.preventDefault();
      section.classList.add('drop-active');
    });
    section.addEventListener('dragleave', (event) => {
      if (!section.contains(event.relatedTarget)) section.classList.remove('drop-active');
    });
    section.addEventListener('drop', (event) => {
      if (!workflowDrag) return;
      event.preventDefault();
      workflowPlace(draft, workflowDrag.key, column.key, null);
    });
    board.appendChild(section);
  });
  return board;
}

function buildWorkflowDetail(draft) {
  const panel = wfEl('section', 'panel wf-detail');
  panel.id = 'wfDetail';
  const item = draft.items.find((entry) => entry.list_id === workflowSelectedKey);
  if (!item) {
    const empty = wfEl('div', 'empty-state');
    empty.append(wfEl('strong', '', 'No sub list selected'), wfEl('span', '', 'Move a sub list to Working On, then click it to write notes and record the actions you did.'));
    panel.appendChild(empty);
    return panel;
  }

  const key = item.list_id;
  const list = findListByKey(key);
  const entry = workflowEntry(draft, key);
  const editable = item.column === 'working';
  const column = workflowColumns.find((col) => col.key === item.column);

  const heading = wfEl('div', 'panel-heading');
  const title = wfEl('div');
  title.append(
    wfEl('h2', '', list ? list.name : (item.list_name || 'Missing list')),
    wfEl('p', 'panel-hint', `${(list ? list.tag : item.list_tag).trim() || 'Untagged'}${list ? ` · ${emailsFor(list).length} email records` : ' · this list is no longer in Main'}`)
  );
  heading.append(title, wfEl('span', 'wf-badge wf-badge-info', column.label));
  panel.appendChild(heading);
  if (!editable) {
    panel.appendChild(wfEl('p', 'email-detail-note', 'Move this sub list to "Working On" to draft notes and log actions. Saved days stay visible below.'));
  }

  const notesField = wfEl('div', 'field field-full');
  const notesLabel = wfEl('label', '', 'Draft notes');
  notesLabel.htmlFor = 'wfNotes';
  const notes = wfEl('textarea', 'wf-notes');
  notes.id = 'wfNotes';
  notes.placeholder = 'Write whatever you need: what you did, problems, accounts to revisit…';
  notes.value = entry.notes;
  notes.disabled = !editable;
  notes.addEventListener('input', () => {
    entry.notes = notes.value;
    touchDraft(draft);
  });
  notesField.append(notesLabel, notes);
  panel.appendChild(notesField);

  const actionsHeading = wfEl('div', 'panel-heading wf-actions-heading');
  const actionsText = wfEl('div');
  actionsText.append(wfEl('h2', '', 'Actions done'), wfEl('p', 'panel-hint', 'Tick the actions you finished. They come from the action library (Day one / two / three).'));
  actionsHeading.appendChild(actionsText);
  panel.appendChild(actionsHeading);

  const assigned = list ? list.actions : [];
  const groupsBox = wfEl('div', 'wf-action-groups');
  actionGroups.forEach((group) => {
    const box = wfEl('div', 'action-group');
    box.appendChild(wfEl('h3', '', group.label));
    const library = mainData.actions[group.key] || [];
    if (library.length === 0) box.appendChild(wfEl('span', 'muted', 'No actions in the library.'));
    library.forEach((libraryAction) => {
      const label = wfEl('label', 'wf-check');
      const box2 = document.createElement('input');
      box2.type = 'checkbox';
      box2.disabled = !editable;
      box2.checked = entry.selected.some((sel) => sel.group === group.key && sel.action === libraryAction.action);
      box2.addEventListener('change', () => {
        entry.selected = entry.selected.filter((sel) => !(sel.group === group.key && sel.action === libraryAction.action));
        if (box2.checked) entry.selected.push({ group: group.key, action: libraryAction.action });
        touchDraft(draft);
      });
      label.append(box2, wfEl('span', '', libraryAction.action));
      if (assigned.some((a) => a.group === group.key && a.action === libraryAction.action)) {
        label.appendChild(wfEl('span', 'wf-badge wf-badge-info', 'assigned'));
      }
      box.appendChild(label);
    });
    groupsBox.appendChild(box);
  });
  panel.appendChild(groupsBox);

  const buttons = wfEl('div', 'panel-actions');
  const saveBtn = wfButton('Save today’s actions draft', 'button button-primary', () => saveWorkflowLog(draft, key, false));
  const saveDoneBtn = wfButton('Save & move to Done', 'button', () => saveWorkflowLog(draft, key, true));
  saveBtn.disabled = !editable;
  saveDoneBtn.disabled = !editable;
  buttons.append(saveDoneBtn, saveBtn);
  panel.appendChild(buttons);

  // Saved days
  const logsHeading = wfEl('div', 'panel-heading wf-actions-heading');
  const logsText = wfEl('div');
  logsText.append(wfEl('h2', '', 'Saved days'), wfEl('p', 'panel-hint', entry.logs.length ? 'Newest first.' : 'Nothing saved for this sub list yet.'));
  logsHeading.appendChild(logsText);
  panel.appendChild(logsHeading);
  entry.logs.forEach((log) => {
    const details = wfEl('details', 'wf-log');
    details.open = log.date === todayDate();
    details.appendChild(wfEl('summary', '', `${log.date} · ${log.actions.length} action${log.actions.length === 1 ? '' : 's'}${log.saved_at ? ` · saved ${log.saved_at.slice(11, 16)}` : ''}`));
    const body = wfEl('div', 'wf-log-body');
    const actionList = wfEl('div', 'wf-log-actions');
    log.actions.forEach((action) => {
      const group = actionGroups.find((g) => g.key === action.group);
      actionList.appendChild(wfEl('span', 'wf-badge wf-badge-info', `${group ? `${group.label}: ` : ''}${action.action}`));
    });
    if (log.actions.length === 0) actionList.appendChild(wfEl('span', 'muted', 'No actions ticked.'));
    body.appendChild(actionList);
    if (log.notes) body.appendChild(wfEl('pre', 'wf-log-notes', log.notes));
    const tools = wfEl('div', 'panel-actions');
    const editBtn = wfButton('Edit', 'button button-quiet', () => editWorkflowLog(draft, key, log));
    editBtn.disabled = !editable;
    editBtn.title = editable ? 'Load this day back into the editor' : 'Move the sub list to Working On to edit';
    tools.append(wfButton('Delete', 'button button-quiet button-danger', () => deleteWorkflowLog(draft, key, log)), editBtn);
    body.appendChild(tools);
    details.appendChild(body);
    panel.appendChild(details);
  });
  return panel;
}

const mergeWorkflowActions = (a, b) => {
  const merged = a.map((item) => ({ ...item }));
  b.forEach((item) => {
    if (!merged.some((known) => known.group === item.group && known.action === item.action)) merged.push({ ...item });
  });
  return merged;
};

function saveWorkflowLog(draft, key, moveToDone) {
  const entry = workflowEntry(draft, key);
  if (entry.selected.length === 0 && !entry.notes.trim()) {
    setStatus('Write some notes or tick at least one action before saving.', true);
    return;
  }
  const stamp = now();
  const date = stamp.slice(0, 10);
  const existing = entry.logs.find((log) => log.date === date);
  const log = {
    date,
    saved_at: stamp,
    notes: [existing && existing.notes, entry.notes.trim()].filter(Boolean).join('\n\n'),
    actions: mergeWorkflowActions(existing ? existing.actions : [], entry.selected)
  };
  entry.logs = entry.logs.filter((item) => item.date !== date);
  entry.logs.push(log);
  entry.logs.sort((a, b) => b.date.localeCompare(a.date));
  entry.notes = '';
  entry.selected = [];
  const list = findListByKey(key);
  const label = list ? list.name : 'sub list';
  if (moveToDone) {
    workflowPlace(draft, key, 'done', null);
  } else {
    touchDraft(draft);
    render();
  }
  setStatus(`Saved today's actions for "${label}"${moveToDone ? ' and moved it to Done' : ''}.`);
}

function editWorkflowLog(draft, key, log) {
  const entry = workflowEntry(draft, key);
  entry.notes = [log.notes, entry.notes.trim()].filter(Boolean).join('\n\n');
  entry.selected = mergeWorkflowActions(log.actions, entry.selected);
  entry.logs = entry.logs.filter((item) => item !== log);
  touchDraft(draft);
  render();
  setStatus(`Loaded ${log.date} back into the editor. Save again to store it.`);
}

async function deleteWorkflowLog(draft, key, log) {
  const confirmed = await askConfirm({
    title: 'Delete this saved day?',
    message: `The notes and actions saved on ${log.date} will be removed from this draft.`,
    confirmLabel: 'Delete',
    kind: 'danger',
    danger: true
  });
  if (!confirmed) return;
  const entry = workflowEntry(draft, key);
  entry.logs = entry.logs.filter((item) => item !== log);
  touchDraft(draft);
  render();
}

initialize().then(async () => {
  const info = await loadUpdateInfo();
  if (info && info.repo) setTimeout(() => checkForUpdates(true), 2500);
});
