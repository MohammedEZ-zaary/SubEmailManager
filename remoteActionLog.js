// Action log: every action that finishes is saved (remoteActionsData.json, through the main process) so the
// user can open it again later. This module keeps the entries in memory and draws the log table.

const { ipcRenderer } = require('electron');
const globalCheck = require('./globalCheck');

let entries = [];

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString();
}

function setEntries(list) {
  entries = Array.isArray(list) ? list.filter((item) => item && typeof item.id === 'string') : [];
}

const get = (id) => entries.find((entry) => entry.id === id) || null;

// Adds the entry, or replaces the one with the same id, and saves it.
async function upsert(entry) {
  const index = entries.findIndex((item) => item.id === entry.id);
  if (index >= 0) entries[index] = entry;
  else entries.unshift(entry);
  return ipcRenderer.invoke('remote:log-save', { entry });
}

async function remove(id) {
  entries = entries.filter((entry) => entry.id !== id);
  return ipcRenderer.invoke('remote:log-delete', { id });
}

function resultText(entry) {
  if (entry.kind === 'newsletters') {
    const counts = entry.counts || {};
    return `Success ${counts.success || 0} · Failed ${counts.failed || 0} · Cancelled ${counts.cancelled || 0}`;
  }
  return entry.check ? globalCheck.summarize(entry.check) : 'No global check';
}

function render(container, { onOpen, onDelete }) {
  container.replaceChildren();
  if (entries.length === 0) {
    container.append(el('p', 'ra-empty', 'No finished actions yet. Every action that finishes is saved here.'));
    return;
  }
  const table = el('table', 'ra-table');
  const head = el('thead');
  const headRow = el('tr');
  ['Finished', 'Action', 'Worker', 'Status', 'Result', ''].forEach((text) => headRow.append(el('th', '', text)));
  head.append(headRow);
  const body = el('tbody');
  entries.forEach((entry) => {
    const row = el('tr');
    const name = entry.kind === 'setup' ? `${entry.actionName} (#${entry.actionNumber})` : (entry.actionName || 'Newsletter subscription');
    const statusCell = el('td');
    const status = String(entry.status || 'unknown');
    statusCell.append(el('span', `ra-pill ra-pill-${status}`, status.replace(/_/g, ' ')));
    const buttons = el('td', 'ra-log-buttons');
    const open = el('button', 'button button-quiet', 'Open');
    open.type = 'button';
    open.addEventListener('click', () => onOpen(entry));
    const del = el('button', 'button button-quiet button-danger', 'Delete');
    del.type = 'button';
    del.addEventListener('click', () => onDelete(entry));
    buttons.append(open, del);
    [formatTime(entry.finishedAt || entry.startedAt), name, entry.workertag || ''].forEach((text) => row.append(el('td', '', text)));
    row.append(statusCell, el('td', '', resultText(entry)), buttons);
    body.append(row);
  });
  table.append(head, body);
  const wrap = el('div', 'ra-table-wrap ra-results');
  wrap.append(table);
  container.append(wrap);
}

const all = () => entries;

module.exports = { setEntries, get, all, upsert, remove, render };
