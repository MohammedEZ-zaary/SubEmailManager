const trackedEmailFields = new Set([
  'password',
  'proxy',
  'proxy_port',
  'backup_email',
  'authontication_code',
  'backup_code'
]);

function parseImportedEmails(text, format, listTag) {
  const delimiter = format === 'excel' ? '\t' : ';';
  const rows = String(text || '').split(/\r?\n/).filter((line) => line.trim())
    .map((line) => line.split(delimiter).map((value) => value.trim()));
  if (rows.length === 0) return [];
  if (rows[0][0].toLowerCase() === 'record id'
    || (rows[0][0].toLowerCase() === 'email' && rows[0][1] && rows[0][1].toLowerCase() === 'password')) {
    rows.shift();
  }

  return rows.map((columns, index) => {
    if (columns.length < 2 || !columns[0]) {
      throw new Error(`Row ${index + 1} must include an email address and password.`);
    }

    let backupEmail = '';
    let authCode = '';
    let backupCode = '';
    let email = columns[0];
    let password = columns[1];
    let proxy = columns[2] || '';
    let proxyPort = columns[3] || '';
    let updateKey = '';
    let lastEdited = '';
    let comments = '';
    const combinedProxyPort = format === 'excel' ? splitCombinedProxyPort(columns[2]) : null;
    const hasAuthCodePrefixInThirdColumn = String(columns[2] || '').toLowerCase().startsWith('auth_code:');
    const hasAuthCodeInThirdColumn = isLikelyAuthCode(columns[2])
      && (hasAuthCodePrefixInThirdColumn || !isLikelyProxyPort(columns[3]));
    const hasAuthCodeAfterProxy = (isProxyValue(columns[2]) || !columns[2])
      && isLikelyAuthCode(columns[3]);
    if (columns.length >= 12 && columns[2].includes('@')) {
      email = columns[2];
      password = columns[3];
      proxy = columns[4];
      proxyPort = columns[5];
      backupEmail = columns[6];
      authCode = columns[7];
      backupCode = columns[8];
      updateKey = columns[9];
      lastEdited = columns[10];
      comments = columns[11];
    } else if (combinedProxyPort) {
      [proxy, proxyPort] = combinedProxyPort;
      const remainingColumns = columns.slice(3);
      [backupEmail, authCode, backupCode] = [
        remainingColumns[0] || '',
        remainingColumns[1] || '',
        remainingColumns[2] || ''
      ];
    } else if (hasAuthCodeInThirdColumn) {
      authCode = columns[2];
      backupCode = columns[3] || '';
      proxy = '';
      proxyPort = '';
    } else if (hasAuthCodeAfterProxy) {
      proxy = columns[2] || '';
      proxyPort = '';
      authCode = columns[3];
      backupCode = columns[4] || '';
    } else if (columns.length >= 7) {
      [backupEmail, authCode, backupCode] = columns.slice(4, 7);
    } else if (columns.length === 6) {
      if (!columns[4].includes('@') && columns[5].includes('@')) {
        [authCode, backupEmail] = columns.slice(4, 6);
      } else if (!columns[4].includes('@')) {
        [authCode, backupCode] = columns.slice(4, 6);
      } else {
        [backupEmail, authCode] = columns.slice(4, 6);
      }
    } else if (columns.length === 5) {
      if (columns[4].includes('@')) backupEmail = columns[4];
      else authCode = columns[4];
    }

    const importedAt = now();
    return {
      id: makeId(),
      tag: listTag,
      email,
      password,
      proxy,
      proxy_port: normalizeProxyPort(proxyPort),
      backup_email: normalizeBackupEmail(backupEmail),
      authontication_code: normalizeAuthCode(authCode),
      backup_code: backupCode,
      the_last_update_key: updateKey,
      last_time_edited: lastEdited || importedAt,
      created_at: importedAt,
      change_history: [],
      comments
    };
  });
}

function isProxyValue(value) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)
    || /^(?:ip_number|proxy|proxy_ip)$/i.test(value);
}

function normalizeBackupEmail(value) {
  const email = String(value || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function normalizeProxyPort(value) {
  return String(value || '').trim() || '0000';
}

function normalizeEmailChangeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((change) => change && typeof change === 'object' && trackedEmailFields.has(change.field))
    .map((change) => {
      const normalized = {
        field: change.field,
        previous_value: String(change.previous_value || ''),
        changed_at: String(change.changed_at || '')
      };
      if (Object.prototype.hasOwnProperty.call(change, 'new_value')) {
        normalized.new_value = String(change.new_value || '');
      }
      return normalized;
    });
}

function appendEmailChangeHistory(record, field, previousValue, changedAt, newValue) {
  if (!trackedEmailFields.has(field)) throw new Error('Choose a supported email field to track.');
  if (!Array.isArray(record.change_history)) record.change_history = [];
  record.change_history.push({
    field,
    previous_value: String(previousValue || ''),
    new_value: String(newValue || ''),
    changed_at: changedAt
  });
}

function splitCombinedProxyPort(value) {
  const parts = String(value || '').split(';').map((part) => part.trim());
  if (parts.length !== 2 || !isProxyValue(parts[0]) || !isLikelyProxyPort(parts[1])) return null;
  return parts;
}

function isLikelyAuthCode(value) {
  if (!value) return false;
  if (value.toLowerCase().startsWith('auth_code:')) return true;
  return !value.includes('@') && !isProxyValue(value) && !isLikelyProxyPort(value);
}

function isLikelyProxyPort(value) {
  return /^(?:\d+|proxy_port|port)$/i.test(value || '');
}

function normalizeAuthCode(value) {
  const code = String(value || '').trim();
  if (!code || code.toLowerCase().startsWith('auth_code:')) return code;
  return `auth_code:${code}`;
}

function applyEmailUpdates(emails, updates, field, editedAt) {
  const allowedFields = new Set([
    'password',
    'proxy',
    'proxy_port',
    'backup_email',
    'authontication_code',
    'backup_code'
  ]);
  if (!allowedFields.has(field)) throw new Error('Choose a supported email field to update.');

  const updateEmails = new Set();
  updates.forEach((update) => {
    const emailKey = update.email.trim().toLowerCase();
    if (updateEmails.has(emailKey)) {
      throw new Error(`The updated list contains "${update.email}" more than once. Remove duplicate rows and try again.`);
    }
    updateEmails.add(emailKey);
  });

  const recordsByEmail = new Map();
  emails.forEach((email) => {
    const emailKey = email.email.trim().toLowerCase();
    if (!recordsByEmail.has(emailKey)) recordsByEmail.set(emailKey, []);
    recordsByEmail.get(emailKey).push(email);
  });

  const counts = { changed: 0, unchanged: 0, unmatched: 0, ambiguous: 0 };
  updates.forEach((update) => {
    const matches = recordsByEmail.get(update.email.trim().toLowerCase()) || [];
    if (matches.length === 0) {
      counts.unmatched += 1;
      return;
    }
    if (matches.length > 1) {
      counts.ambiguous += 1;
      return;
    }

    const record = matches[0];
    const value = field === 'authontication_code'
      ? normalizeAuthCode(update.authontication_code)
      : field === 'backup_email'
        ? normalizeBackupEmail(update.backup_email)
        : field === 'proxy_port'
          ? normalizeProxyPort(update.proxy_port)
          : update[field];
    if (String(record[field] || '') === value) {
      counts.unchanged += 1;
      return;
    }

    appendEmailChangeHistory(record, field, record[field], editedAt, value);
    record[field] = value;
    record.the_last_update_key = field;
    record.last_time_edited = editedAt;
    counts.changed += 1;
  });
  return counts;
}

function makeId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `email-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function now() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

function getEmailColumns() {
  return [
    ['email', 'Email'],
    ['password', 'Password'],
    ['proxy', 'Proxy'],
    ['proxy_port', 'Proxy port'],
    ['backup_email', 'Backup email'],
    ['authontication_code', 'Authentication code'],
    ['backup_code', 'Backup code']
  ];
}

function formatEmailData(emails, delimiter, removeEmptyFields = false) {
  const columns = getEmailColumns();
  return [
    columns.map(([, label]) => label).join(delimiter),
    ...emails.map((email) => {
      const values = columns.map(([key]) => String(email[key] || ''));
      return (removeEmptyFields ? values.filter((value) => value !== '') : values).join(delimiter);
    })
  ].join('\n');
}

// Raw text copy: no header line. Columns: email;password;proxy;proxy_port;backup_email;auth_code.
// Empty values are skipped, so the backup email and the auth code are only added when the record has them.
function formatRawCopyData(emails) {
  const keys = ['email', 'password', 'proxy', 'proxy_port', 'backup_email', 'authontication_code'];
  return emails
    .map((email) => keys.map((key) => String(email[key] || '')).filter((value) => value !== '').join(';'))
    .join('\n');
}

function extractEmailsForRemoval(text) {
  const seen = new Set();
  const emails = [];
  String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line) => {
      // Accepts: email | email;password | full rows. Only the email column is used.
      // Rows that start with a record id (id;...;email) fall back to the first column holding an "@".
      const tokens = line.split(/[;\t]/).map((token) => token.trim());
      const first = tokens[0].toLowerCase();
      if (!first || first === 'email' || first === 'record id') return;
      const candidate = first.includes('@')
        ? first
        : (tokens.slice(1, 3).find((token) => token.includes('@')) || '').toLowerCase();
      if (!candidate || seen.has(candidate)) return;
      seen.add(candidate);
      emails.push(candidate);
    });
  return emails;
}


if (typeof module !== 'undefined') {
  module.exports = {
    parseImportedEmails,
    normalizeAuthCode,
    normalizeBackupEmail,
    normalizeProxyPort,
    normalizeEmailChangeHistory,
    appendEmailChangeHistory,
    applyEmailUpdates,
    formatEmailData,
    formatRawCopyData,
    getEmailColumns,
    extractEmailsForRemoval
  };
}
