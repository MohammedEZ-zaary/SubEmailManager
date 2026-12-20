// "After the action" steps: an optional extra call to the worker that runs once a custom action has finished
// (and its global check is done). The result is shown in its own panel under the global check and is saved
// in the action log entry (entry.extras[stepId]), so it can be opened again later.
//
// A step is chosen per custom action (the "After the action finishes" list in the form). To add another step:
//   1. add a main-process handler in remoteServer.js (like 'remote:sort-spam'),
//   2. add the step id to AFTER_STEPS in remoteActionsStore.js,
//   3. describe it below: its channel, columns and how a reply becomes table rows.
// Every step answers the same shape { ranAt, title, columns, rows, total, summary } or { ranAt, error },
// so the panel in remoteSetupAction.js draws all of them the same way.

const { ipcRenderer } = require('electron');

// Rows kept in the action log. The full result stays on the worker.
const MAX_STORED_ROWS = 1000;

// How many of the top rows the panel can select (0 = all rows).
const TOP_CHOICES = [5, 10, 30, 50, 100, 0];

const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const STEPS = {
  sortSpam: {
    label: 'Sort spam count',
    hint: 'Calls POST /api/sort-spam on the worker: it reads INBOX_SPAM_COUNT.txt, sorts it by spam count (highest first) and saves INBOX_SPAM_COUNT_OUTPUT.txt.',
    channel: 'remote:sort-spam',
    title: 'Spam count, highest first',
    columns: ['Email', 'Spam', 'Inbox'],
    // The column that holds the email address. It lets the panel copy the top emails as raw text (with their
    // sub list data) and start a live check with them.
    emailIndex: 0,
    copyNote: 'email;spam;inbox',
    // The API answers a JSON array of { spam, inbox, email }.
    records(data) {
      const list = Array.isArray(data) ? data
        : (data && Array.isArray(data.records) ? data.records
          : (data && Array.isArray(data.data) ? data.data : null));
      return list;
    },
    row: (record) => [record && record.email ? String(record.email) : null, number(record && record.spam), number(record && record.inbox)],
    summary(records) {
      const spam = records.reduce((sum, record) => sum + (number(record && record.spam) || 0), 0);
      const top = records[0];
      const topText = top && number(top.spam) !== null ? ` · highest ${top.email || 'unknown email'} (${top.spam.toLocaleString()})` : '';
      return `${records.length.toLocaleString()} record${records.length === 1 ? '' : 's'} · total spam ${spam.toLocaleString()}${topText}`;
    }
  }
};

// Runs one step on a worker. Never throws: a failure comes back as { ranAt, error }.
async function run(id, workertag) {
  const step = STEPS[id];
  const ranAt = new Date().toISOString();
  if (!step) return { ranAt, error: `Unknown step "${id}".` };
  try {
    const reply = await ipcRenderer.invoke(step.channel, { workertag });
    if (!reply || !reply.ok) return { ranAt, error: (reply && reply.error) || 'The worker did not answer.' };
    const records = step.records(reply.data);
    if (!records) return { ranAt, error: 'The worker sent an unexpected reply.' };
    return {
      ranAt,
      title: step.title,
      columns: step.columns,
      rows: records.slice(0, MAX_STORED_ROWS).map(step.row),
      total: records.length,
      summary: step.summary(records)
    };
  } catch (error) {
    return { ranAt, error: error.message || String(error) };
  }
}

module.exports = { STEPS, TOP_CHOICES, MAX_STORED_ROWS, run };
