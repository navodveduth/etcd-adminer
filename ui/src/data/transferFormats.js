import { Document, Scalar, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import {
  normalizeTransferRecords,
  parseTransfer,
  TRANSFER_MAX_FILE_BYTES,
  TRANSFER_MAX_RECORDS,
} from './transfer';

export const TRANSFER_FORMATS = {
  json: { label: 'JSON', extension: 'json', contentType: 'application/json' },
  yaml: { label: 'YAML', extension: 'yaml', contentType: 'application/yaml' },
  out: { label: 'Plain .out', extension: 'out', contentType: 'text/plain;charset=utf-8' },
};

function checkSize(text) {
  if (new TextEncoder().encode(text).length > TRANSFER_MAX_FILE_BYTES) {
    throw new Error('Files must be at most 32 MiB. Narrow the prefix or split the file.');
  }
}

export async function readTransferText(file) {
  if (file.size > TRANSFER_MAX_FILE_BYTES) {
    throw new Error('File exceeds 32 MiB.');
  }

  const bytes = await file.arrayBuffer();

  if (bytes.byteLength > TRANSFER_MAX_FILE_BYTES) {
    throw new Error('File exceeds 32 MiB.');
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(
      'Transfer files must be valid UTF-8. Use JSON/YAML base64 fields for arbitrary binary data.',
    );
  }
}

export function transferFileFormat(name) {
  const extension = name.split('.').at(-1).toLowerCase();

  if (extension === 'yml' || extension === 'yaml') {
    return 'yaml';
  }

  if (extension === 'out') {
    return 'out';
  }

  if (extension === 'json') {
    return 'json';
  }

  throw new Error('Choose a .json, .yaml, .yml or .out file, or select its format explicitly.');
}

function plainNode(node) {
  return node && !node.tag && !node.anchor;
}

function yamlRecords(text) {
  const document = parseDocument(text, {
    version: '1.2',
    strict: true,
    uniqueKeys: true,
    prettyErrors: false,
  });

  if (document.errors.length || document.warnings.length) {
    throw new Error(
      'Invalid YAML. Use one document containing a key/value list; duplicate fields and custom tags are not supported.',
    );
  }

  let list = document.contents;

  if (isMap(list) && plainNode(list)) {
    const fields = new Map();

    for (const pair of list.items) {
      if (
        !isScalar(pair.key) ||
        !plainNode(pair.key) ||
        !['version', 'revision', 'records'].includes(pair.key.value)
      ) {
        throw new Error('Expected a YAML key/value list or version-1 records envelope.');
      }

      fields.set(pair.key.value, pair.value);
    }

    const version = fields.get('version');

    if (!isScalar(version) || !plainNode(version) || version.value !== 1) {
      throw new Error('YAML envelopes require version: 1. A bare key/value list is also accepted.');
    }

    list = fields.get('records');
  }

  if (
    !isSeq(list) ||
    !plainNode(list) ||
    list.items.length < 1 ||
    list.items.length > TRANSFER_MAX_RECORDS
  ) {
    throw new Error('Expected a YAML list with 1–10,000 key/value records.');
  }

  // Read only the shallow scalar schema. Never resolve aliases, construct tagged
  // objects, or expand arbitrary nested YAML into JavaScript objects.
  return list.items.map((item) => {
    if (!isMap(item) || !plainNode(item)) {
      throw new Error(
        'Each YAML record must contain key/value strings. Anchors and aliases are not supported.',
      );
    }

    const record = {};

    for (const pair of item.items) {
      if (
        !isScalar(pair.key) ||
        !plainNode(pair.key) ||
        !['key', 'value', 'keyBase64', 'valueBase64', 'expectedRevision'].includes(
          pair.key.value,
        ) ||
        !isScalar(pair.value) ||
        !plainNode(pair.value)
      ) {
        throw new Error(
          'YAML records require scalar key/value fields, without aliases, tags or nested objects.',
        );
      }

      if (pair.key.value === 'expectedRevision') {
        continue;
      }

      if (typeof pair.value.value !== 'string') {
        throw new Error(
          'YAML keys and values must be strings. Quote numbers/booleans and use value: | for multiline content.',
        );
      }

      record[pair.key.value] = pair.value.value;
    }

    return record;
  });
}

function validateOutRecord(record) {
  if (
    typeof record.key !== 'string' ||
    typeof record.value !== 'string' ||
    !record.key.startsWith('/') ||
    /[\u0000-\u001f\u007f]/.test(record.key) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(record.value)
  ) {
    throw new Error(
      '.out requires single-line absolute text keys and text values without binary/control bytes. Use JSON or YAML instead.',
    );
  }
}

function outRecords(text) {
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const headers = [];

  for (const match of input.matchAll(/^\/[^\r\n]*(?:\r?\n|$)/gm)) {
    if (headers.length === TRANSFER_MAX_RECORDS) {
      throw new Error('.out files support up to 10,000 records.');
    }

    headers.push(match);
  }

  if (!headers.length || headers[0].index !== 0) {
    throw new Error('.out must start with an unindented /absolute/key line followed by its value.');
  }

  const separator = headers[0][0].endsWith('\r\n') ? '\r\n' : '\n';

  return headers.map((header, index) => {
    if (!header[0].endsWith(separator)) {
      throw new Error(
        '.out key lines need consistent LF or CRLF line endings and a following value line.',
      );
    }

    const key = header[0].slice(0, -separator.length);
    const next = headers[index + 1];
    let value = input.slice(header.index + header[0].length, next ? next.index : input.length);

    if (value.endsWith(separator)) {
      // Remove exactly one record separator, retaining all value newlines.
      value = value.slice(0, -separator.length);
    } else if (next || value === '') {
      throw new Error(
        '.out has a missing value line or record separator. Empty values need a blank line after the key.',
      );
    }

    const record = { key, value };

    validateOutRecord(record);

    return record;
  });
}

export function parseTransferFile(text, format = 'json') {
  checkSize(text);

  if (format === 'json') {
    return parseTransfer(text);
  }

  if (format !== 'yaml' && format !== 'out') {
    throw new Error('Unsupported transfer format. Choose JSON, YAML or .out.');
  }

  return normalizeTransferRecords(format === 'yaml' ? yamlRecords(text) : outRecords(text));
}

function yamlTransfer(records) {
  const document = new Document(records);

  for (const item of document.contents.items) {
    for (const pair of item.items) {
      pair.value.type =
        pair.key.value === 'key'
          ? Scalar.PLAIN
          : pair.key.value === 'value' && pair.value.value.includes('\n')
            ? Scalar.BLOCK_LITERAL
            : Scalar.QUOTE_DOUBLE;
    }
  }

  return document.toString({ lineWidth: 0, indent: 2 });
}

export function formatTransferFile({ records, revision }, format = 'json') {
  let text;

  if (format === 'json') {
    text = JSON.stringify({ version: 1, revision, records }, null, 2);
  } else if (format === 'yaml') {
    text = yamlTransfer(records);
  } else if (format === 'out') {
    text = records
      .map((record) => {
        validateOutRecord(record);

        if (/^\//m.test(record.value)) {
          throw new Error(
            '.out is ambiguous when a value contains a line starting with /. Choose YAML or JSON; no file was downloaded.',
          );
        }

        return `${record.key}\n${record.value}\n`;
      })
      .join('');
  } else {
    throw new Error('Unsupported transfer format. Choose JSON, YAML or .out.');
  }

  checkSize(text);

  return text;
}
