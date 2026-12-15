import { expect, it } from 'vitest';
import { encodeKey, readableTransferRecord } from './transfer';
import {
  formatTransferFile,
  parseTransferFile,
  readTransferText,
  transferFileFormat,
} from './transferFormats';

function records(values) {
  return values.map(([key, value]) => {
    return { keyBase64: encodeKey(key), valueBase64: encodeKey(value) };
  });
}

it('exports the requested YAML key/value list with literal multiline values and quoted strings', () => {
  const source = records([
    ['/system/demo/events', '- name: "TripCreated"\n  version: 23\n'],
    ['/system/demo/enabled', 'true'],
    ['/system/demo/retry', '-1'],
    ['/system/demo/empty', ''],
  ]);
  const text = formatTransferFile(
    { records: source.map(readableTransferRecord), revision: '42' },
    'yaml',
  );

  expect(text).toContain('- key: /system/demo/events\n  value: |\n    - name: "TripCreated"');
  expect(text).toContain('value: "true"');
  expect(text).toContain('value: "-1"');
  expect(text).toContain('value: ""');
  expect(parseTransferFile(text, 'yaml')).toEqual(source);
});

it('round trips YAML strings without stripping BOMs, newlines, whitespace or control data', () => {
  const values = [
    '',
    'single',
    'line\nnext',
    'line\n',
    'line\n\n',
    'line\r\nnext\r\n',
    '\uFEFFvalue',
    '  indented\n\tlast  ',
    '\0\u0001\nvalue',
    '/absolute/value\nnext',
  ];
  const source = records(
    values.map((value, index) => {
      return [`/key/${index}`, value];
    }),
  );

  source.push(...records([['/multiline\nkey', 'value']]));

  const text = formatTransferFile({ records: source.map(readableTransferRecord) }, 'yaml');

  expect(parseTransferFile(text, 'yaml')).toEqual(source);
});

it('preserves binary fallback fields and accepts legacy version-1 YAML envelopes', () => {
  const source = [
    { keyBase64: '/wA=', valueBase64: '/w==' },
    { keyBase64: encodeKey('/binary'), valueBase64: '/wA=' },
  ];
  const text = formatTransferFile({ records: source.map(readableTransferRecord) }, 'yaml');

  expect(text).toContain('keyBase64: "/wA="');
  expect(parseTransferFile(text, 'yaml')).toEqual(source);

  expect(
    parseTransferFile(
      'version: 1\nrevision: "40"\nrecords:\n  - key: /a\n    value: "value"\n    expectedRevision: "999"\n',
      'yaml',
    ),
  ).toEqual(records([['/a', 'value']]));
});

it('rejects YAML aliases, tags, duplicate fields, nested values, non-string values and multiple documents', () => {
  const invalid = [
    '- key: /a\n  value: true\n',
    '- key: /a\n  value: 1000\n',
    '- key: /a\n  value: null\n',
    '- key: /a\n  value:\n    nested: object\n',
    '- key: /a\n  value: [a, b]\n',
    '- key: /a\n  value: a\n  value: b\n',
    '- key: /a\n  value: &shared text\n- key: /b\n  value: *shared\n',
    '- key: /a\n  value: !!str 123\n',
    '- key: /a\n  value: !custom text\n',
    '- key: /a\n  value: text\n---\n- key: /b\n  value: text\n',
    '- key: /a\n  value: first\n- key: /a\n  value: duplicate\n',
  ];

  for (const text of invalid) {
    expect(() => {
      return parseTransferFile(text, 'yaml');
    }).toThrow();
  }
});

it('exports and imports raw .out with multiline values and exact trailing newline preservation', () => {
  const source = records([
    ['/system/demo/client_id', 'test-client'],
    ['/system/demo/url', 'https://api.example.test/v1/'],
    [
      '/system/demo/tenants',
      '- tenant_id: t0001\n  enabled: true\n- tenant_id: t0002\n  enabled: false',
    ],
    ['/system/demo/empty', ''],
    ['/system/demo/newlines', 'line\n\n'],
  ]);
  const text = formatTransferFile({ records: source.map(readableTransferRecord) }, 'out');

  expect(text).toContain(
    '/system/demo/client_id\ntest-client\n/system/demo/url\nhttps://api.example.test/v1/\n',
  );

  expect(text).toContain('/system/demo/tenants\n- tenant_id: t0001\n  enabled: true\n');
  expect(parseTransferFile(text, 'out')).toEqual(source);
});

it('accepts CRLF-delimited .out and an unterminated final value without trimming its data', () => {
  const text = '/a\r\nfirst\r\nsecond\r\n/b\r\nlast  ';

  expect(parseTransferFile(text, 'out')).toEqual(
    records([
      ['/a', 'first\r\nsecond'],
      ['/b', 'last  '],
    ]),
  );

  expect(parseTransferFile('\uFEFF/a\n\n', 'out')).toEqual(records([['/a', '']]));
});

it('rejects ambiguous or unsupported .out exports rather than corrupting backup data', () => {
  const invalid = [
    [{ key: '/a', value: '/a/value' }],
    [{ key: '/a', value: 'first\n/new/key\nlast' }],
    [{ key: '/multi\nkey', value: 'text' }],
    [{ key: 'relative', value: 'text' }],
    [{ key: '/a', valueBase64: '/w==' }],
    [{ keyBase64: '/w==', value: 'text' }],
    [{ key: '/a', value: '\0' }],
  ];

  for (const items of invalid) {
    expect(() => {
      return formatTransferFile({ records: items }, 'out');
    }).toThrow();
  }
});

it('rejects malformed .out, missing value lines and duplicate inferred keys', () => {
  for (const text of [
    'not a key\nvalue\n',
    '/a\n',
    '/a\n/b\ntext\n',
    '/a\ntext\n/a\nother\n',
    '/a\n\0\n',
  ]) {
    expect(() => {
      return parseTransferFile(text, 'out');
    }).toThrow();
  }
});

it('detects formats by extension without sniffing or executing file contents', () => {
  expect(transferFileFormat('backup.JSON')).toBe('json');
  expect(transferFileFormat('backup.yml')).toBe('yaml');
  expect(transferFileFormat('backup.YAML')).toBe('yaml');
  expect(transferFileFormat('backup.out')).toBe('out');

  expect(() => {
    return transferFileFormat('backup.txt');
  }).toThrow('select its format');
});

it('rejects invalid UTF-8 file bytes instead of silently replacing them', async () => {
  const file = {
    size: 4,
    arrayBuffer: async () => {
      return Uint8Array.from([47, 97, 10, 255]).buffer;
    },
  };

  await expect(readTransferText(file)).rejects.toThrow('valid UTF-8');

  await expect(
    readTransferText({
      size: 3,
      arrayBuffer: async () => {
        return new TextEncoder().encode('日本語').buffer;
      },
    }),
  ).resolves.toBe('日本語');
});
