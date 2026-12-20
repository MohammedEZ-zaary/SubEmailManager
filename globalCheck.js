// Global check, run after an action finishes on a worker.
// The worker keeps three result files in the same raw text format as a sub list copy
// (email;password;proxy;proxy_port;backup_email;auth_code):
//   BadProxy.txt, NotOk.txt, OK.txt
// The check reads them through the API and finds the emails of the selected sub lists in each file.
// The matching records are cloned from the sub lists, so they can be copied as raw text.

const dataUtils = require('./data-utils');

const CHECK_FILES = [
  { key: 'badProxy', lookingFor: 'BadProxy', label: 'Bad proxy', file: 'BadProxy.txt' },
  { key: 'notOk', lookingFor: 'NotOK', label: 'Not OK', file: 'NotOk.txt' },
  { key: 'ok', lookingFor: 'OK', label: 'OK', file: 'OK.txt' }
];

const RECORD_FIELDS = ['email', 'password', 'proxy', 'proxy_port', 'backup_email', 'authontication_code', 'backup_code'];

// The API answers { status: "ok", data: "<file text>" }. Returns the file text, or null for an unexpected reply.
function fileTextFromReply(body) {
  if (typeof body === 'string') return body;
  if (body && typeof body.data === 'string') return body.data;
  if (body && body.data && typeof body.data.data === 'string') return body.data.data;
  return null;
}

function cloneRecord(record) {
  const copy = {};
  RECORD_FIELDS.forEach((field) => { copy[field] = String(record[field] || ''); });
  return copy;
}

// files: { badProxy: { text } | { error }, notOk: ..., ok: ... }
// lists: [{ emails: [record, ...] }, ...]  (the sub lists that were selected)
// onlyEmails (optional): when the run did not send every email of the lists (a live check, or a queue step after
//   some emails were removed), only these emails are compared.
function buildCheck(files, lists, onlyEmails) {
  const only = Array.isArray(onlyEmails)
    ? new Set(onlyEmails.map((email) => String(email || '').trim().toLowerCase()))
    : null;
  const records = new Map();
  lists.forEach((list) => list.emails.forEach((record) => {
    const key = String(record.email || '').trim().toLowerCase();
    if (key && !records.has(key) && (!only || only.has(key))) records.set(key, record);
  }));

  const result = {};
  CHECK_FILES.forEach(({ key, file }) => {
    const source = files[key];
    if (!source || source.error) {
      result[key] = { file, error: (source && source.error) || 'The file was not read.', count: 0, fileCount: 0, notInListsCount: 0, records: [] };
      return;
    }
    const emails = dataUtils.extractEmailsForRemoval(source.text);
    const found = [];
    let notInListsCount = 0;
    emails.forEach((email) => {
      const record = records.get(email);
      if (record) found.push(cloneRecord(record));
      else notInListsCount += 1;
    });
    result[key] = { file, count: found.length, fileCount: emails.length, notInListsCount, records: found };
  });
  return result;
}

const rawText = (records) => dataUtils.formatRawCopyData(records);

function summarize(check) {
  return CHECK_FILES.map(({ key, label }) => `${label} ${check && check[key] ? check[key].count : 0}`).join(' · ');
}

// Counts used to decide what a finished action needs. unreadable = the files that could not be read or compared.
function issues(check) {
  const out = { badProxy: 0, notOk: 0, ok: 0, unreadable: [] };
  CHECK_FILES.forEach(({ key, label }) => {
    const section = check && check[key];
    if (!section || section.error) out.unreadable.push(label);
    else out[key] = section.count;
  });
  return out;
}

// The emails (lower case) of the records found in one check section.
function emailsOf(section) {
  if (!section || !Array.isArray(section.records)) return [];
  return section.records.map((record) => String(record.email || '').trim().toLowerCase()).filter(Boolean);
}

module.exports = { CHECK_FILES, fileTextFromReply, buildCheck, rawText, summarize, issues, emailsOf };
