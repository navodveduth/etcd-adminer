export const TRANSFER_MAX_RECORDS = 10000;

export const TRANSFER_MAX_FILE_BYTES = 32 * 1024 * 1024;

export const TRANSFER_BATCH_RECORDS = 50;

export const TRANSFER_BATCH_BYTES = 768 * 1024;

export function encodeKey(key) {
  return btoa(
    Array.from(new TextEncoder().encode(key), (byte) => {
      return String.fromCharCode(byte);
    }).join(''),
  );
}

function decodeText(encoded) {
  // Preserve a leading UTF-8 BOM as data rather than silently stripping bytes.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    Uint8Array.from(atob(encoded), (char) => {
      return char.charCodeAt(0);
    }),
  );
}

function fieldBytes(record, field) {
  const encodedField = `${field}Base64`;
  const plain = Object.hasOwn(record, field);
  const encoded = Object.hasOwn(record, encodedField);

  if (plain === encoded) {
    throw new Error(`Each record needs exactly one ${field} or ${encodedField} string.`);
  }

  if (typeof record[plain ? field : encodedField] !== 'string') {
    throw new Error(
      'Keys and values must be strings. Put JSON/YAML content inside a value string.',
    );
  }

  if (plain) {
    const bytes = encodeKey(record[field]);

    if (decodeText(bytes) !== record[field]) {
      throw new Error(
        'Text contains an unpaired Unicode surrogate; use valid UTF-8 or base64 bytes.',
      );
    }

    return atob(bytes);
  }

  try {
    return atob(record[encodedField]);
  } catch {
    throw new Error('Invalid base64 key or value.');
  }
}

export function normalizeTransferRecords(records, { allowEmpty = false } = {}) {
  if (
    !Array.isArray(records) ||
    (!allowEmpty && records.length === 0) ||
    records.length > TRANSFER_MAX_RECORDS
  ) {
    throw new Error('Expected 1–10,000 records. Narrow the prefix or split the file.');
  }

  const seen = new Set();

  return records.map((record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('Each record must be a key/value object.');
    }

    const key = fieldBytes(record, 'key');
    const value = fieldBytes(record, 'value');

    if (!key.length || key.length > 8192 || value.length > 128 * 1024 || seen.has(key)) {
      throw new Error('Keys must be unique (1–8192 bytes); values must be at most 128 KiB.');
    }

    seen.add(key);

    // Source revisions and leases are intentionally discarded. Destination CAS
    // revisions are collected by a fresh authenticated preview before applying.
    return { keyBase64: btoa(key), valueBase64: btoa(value) };
  });
}

export function parseTransfer(text) {
  if (new TextEncoder().encode(text).length > TRANSFER_MAX_FILE_BYTES) {
    throw new Error('Files must be at most 32 MiB. Narrow the prefix or split the file.');
  }

  const file = JSON.parse(text);

  if (!Array.isArray(file) && (!file || file.version !== 1 || !Array.isArray(file.records))) {
    throw new Error('Expected a version 1 records envelope or an array of key/value records.');
  }

  return normalizeTransferRecords(Array.isArray(file) ? file : file.records);
}

export function readableTransferRecord(record) {
  const result = {};

  for (const field of ['key', 'value']) {
    try {
      result[field] = decodeText(record[`${field}Base64`]);
    } catch {
      result[`${field}Base64`] = record[`${field}Base64`];
    }
  }

  return result;
}

export function splitTransferBatches(records) {
  const batches = [];
  let batch = [];
  let size = 0;

  for (const record of records) {
    const bytes = atob(record.keyBase64).length + atob(record.valueBase64).length;

    if (
      batch.length &&
      (batch.length === TRANSFER_BATCH_RECORDS || size + bytes > TRANSFER_BATCH_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      size = 0;
    }

    batch.push(record);
    size += bytes;
  }

  if (batch.length) {
    batches.push(batch);
  }

  return batches;
}

export function displayKey(encoded) {
  try {
    return decodeText(encoded);
  } catch {
    return `${encoded} (base64)`;
  }
}
