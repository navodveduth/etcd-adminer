import { expect, it } from 'vitest';
import {
  displayKey,
  encodeKey,
  parseTransfer,
  readableTransferRecord,
  splitTransferBatches,
  TRANSFER_MAX_FILE_BYTES,
} from './transfer';

it('round trips UTF-8 and preserves binary records without trusting source revisions', () => {
  const key = encodeKey('/日本語');

  expect(displayKey(key)).toBe('/日本語');

  expect(
    parseTransfer(
      JSON.stringify({
        version: 1,
        records: [{ keyBase64: key, valueBase64: '/wA=', expectedRevision: '99' }],
      }),
    ),
  ).toEqual([{ keyBase64: key, valueBase64: '/wA=' }]);
});

it('rejects duplicate keys, unknown formats and oversized input', () => {
  const record = { keyBase64: 'YQ==', valueBase64: '' };

  expect(() => {
    return parseTransfer(JSON.stringify({ version: 1, records: [record, record] }));
  }).toThrow('unique');

  expect(() => {
    return parseTransfer('{"version":2,"records":[]}');
  }).toThrow('version 1');

  expect(() => {
    return parseTransfer('x'.repeat(TRANSFER_MAX_FILE_BYTES + 1));
  }).toThrow('32 MiB');
});

it('accepts plain strings in envelopes and bare arrays without coercing values', () => {
  const records = [
    { key: '/日本語', value: 'first\nsecond\r\n\uFEFF' },
    { key: '/empty', value: '' },
  ];
  const expected = records.map(({ key, value }) => {
    return { keyBase64: encodeKey(key), valueBase64: encodeKey(value) };
  });

  expect(parseTransfer(JSON.stringify(records))).toEqual(expected);
  expect(parseTransfer(JSON.stringify({ version: 1, records }))).toEqual(expected);

  expect(() => {
    return parseTransfer(JSON.stringify([{ key: '/json', value: { hello: true } }]));
  }).toThrow('must be strings');
});

it('preserves BOMs and binary bytes in human-readable export/import round trips', () => {
  const records = [
    { keyBase64: encodeKey('\uFEFF/key'), valueBase64: encodeKey('\uFEFFvalue\n') },
    { keyBase64: '/wA=', valueBase64: 'AAH/' },
    { keyBase64: encodeKey('/binary'), valueBase64: '/w==' },
  ];
  const readable = records.map(readableTransferRecord);

  expect(readable).toEqual([
    { key: '\uFEFF/key', value: '\uFEFFvalue\n' },
    { keyBase64: '/wA=', valueBase64: 'AAH/' },
    { key: '/binary', valueBase64: '/w==' },
  ]);

  expect(parseTransfer(JSON.stringify({ version: 1, records: readable }))).toEqual(records);
});

it('rejects ambiguous encodings, malformed records, lossy Unicode and duplicate byte keys', () => {
  const invalid = [
    [null],
    [{ key: '/a', keyBase64: encodeKey('/a'), value: '' }],
    [{ key: '/a', value: '', valueBase64: '' }],
    [{ key: '\uD800', value: '' }],
    [{ key: '', value: '' }],
    [{ key: '/a', valueBase64: '!' }],
    [
      { key: '/a', value: '' },
      { keyBase64: encodeKey('/a'), valueBase64: '' },
    ],
  ];

  for (const records of invalid) {
    expect(() => {
      return parseTransfer(JSON.stringify(records));
    }).toThrow();
  }
});

it('accepts a whole export and splits requests by count and decoded bytes', () => {
  const records = parseTransfer(
    JSON.stringify(
      Array.from({ length: 121 }, (_, index) => {
        return { key: `/key/${index}`, value: '' };
      }),
    ),
  );

  expect(
    splitTransferBatches(records).map((batch) => {
      return batch.length;
    }),
  ).toEqual([50, 50, 21]);

  const large = parseTransfer(
    JSON.stringify(
      Array.from({ length: 10 }, (_, index) => {
        return { key: `/key/${index}`, value: 'x'.repeat(128 * 1024) };
      }),
    ),
  );
  const batches = splitTransferBatches(large);

  expect(batches.flat()).toEqual(large);

  expect(
    batches.every((batch) => {
      return batch.length <= 5;
    }),
  ).toBe(true);
});

it('rejects oversized values, oversized keys and files with excessive record counts', () => {
  for (const records of [
    [{ key: '/large', value: 'x'.repeat(128 * 1024 + 1) }],
    [{ key: 'x'.repeat(8193), value: '' }],
    Array.from({ length: 10001 }, (_, index) => {
      return { key: `/key/${index}`, value: '' };
    }),
  ]) {
    expect(() => {
      return parseTransfer(JSON.stringify(records));
    }).toThrow();
  }
});
