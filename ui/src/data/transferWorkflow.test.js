import { expect, it, vi } from 'vitest';
import { encodeKey, parseTransfer } from './transfer';
import { applyTransfer, exportAllRecords, previewTransfer } from './transferWorkflow';

function record(key = '/app/a', value = 'hello') {
  return { keyBase64: encodeKey(key), valueBase64: encodeKey(value) };
}

function options() {
  return { signal: new AbortController().signal, onProgress: vi.fn() };
}

it('automatically follows snapshot pages and exports readable strings in one envelope', async () => {
  const service = {
    ExportPage: vi
      .fn()
      .mockResolvedValueOnce({
        revision: '9007199254740993',
        records: [record()],
        hasMore: true,
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        revision: '9007199254740993',
        records: [record('/app/b', 'value\n')],
        hasMore: false,
      }),
  };
  const settings = options();
  const result = await exportAllRecords(service, '/app/', settings);

  expect(
    service.ExportPage.mock.calls.map(([params]) => {
      return params;
    }),
  ).toEqual([
    { prefix: '/app/', cursor: '' },
    { prefix: '/app/', cursor: 'next' },
  ]);

  expect(JSON.parse(result.text)).toEqual({
    version: 1,
    revision: '9007199254740993',
    records: [
      { key: '/app/a', value: 'hello' },
      { key: '/app/b', value: 'value\n' },
    ],
  });

  expect(parseTransfer(result.text)).toEqual([record(), record('/app/b', 'value\n')]);
  expect(result).toMatchObject({ count: 2, pages: 2 });
});

it('exports an empty prefix as a complete empty file', async () => {
  const service = {
    ExportPage: vi.fn().mockResolvedValue({ revision: '1', records: [], hasMore: false }),
  };

  expect(JSON.parse((await exportAllRecords(service, '', options())).text).records).toEqual([]);
});

it('refuses changed snapshots, repeated cursors, duplicate keys and out-of-prefix responses', async () => {
  const first = { revision: '42', records: [record()], hasMore: true, nextCursor: 'next' };
  const invalid = [
    { revision: '43', records: [record('/app/b')], hasMore: false },
    { revision: '42', records: [record('/app/b')], hasMore: true, nextCursor: 'next' },
    { revision: '42', records: [record()], hasMore: false },
    { revision: '42', records: [record('/other')], hasMore: false },
    { revision: '42', records: [], hasMore: true, nextCursor: 'another' },
  ];

  for (const last of invalid) {
    const service = {
      ExportPage: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(last),
    };

    await expect(exportAllRecords(service, '/app/', options())).rejects.toThrow();
    expect(service.ExportPage).toHaveBeenCalledTimes(2);
  }
});

it('does not return a partial export on request failure or cancellation', async () => {
  const service = {
    ExportPage: vi
      .fn()
      .mockResolvedValueOnce({
        revision: '1',
        records: [record()],
        hasMore: true,
        nextCursor: 'next',
      })
      .mockRejectedValueOnce(new Error('compacted')),
  };

  await expect(exportAllRecords(service, '/app/', options())).rejects.toThrow('compacted');

  const abort = new AbortController();

  abort.abort();
  service.ExportPage.mockClear();

  await expect(exportAllRecords(service, '/app/', { signal: abort.signal })).rejects.toThrow(
    'Aborted',
  );

  expect(service.ExportPage).not.toHaveBeenCalled();
});

it('bounds an all-prefix export by total key count', async () => {
  let page = 0;
  const service = {
    ExportPage: vi.fn(async () => {
      page++;

      return {
        revision: '1',
        hasMore: true,
        nextCursor: `page-${page}`,
        records: Array.from({ length: 20 }, (_, i) => {
          return record(`/app/${page}/${i}`);
        }),
      };
    }),
  };

  await expect(exportAllRecords(service, '/app/', options())).rejects.toThrow('10,000 keys');
  expect(service.ExportPage).toHaveBeenCalledTimes(501);
});

it('stops export when its phase time budget is exhausted', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(300001);
  const service = { ExportPage: vi.fn() };

  try {
    await expect(exportAllRecords(service, '/app/', options())).rejects.toThrow('five-minute');
    expect(service.ExportPage).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
});

it('previews every bounded batch and uses fresh destination revisions, not source revisions', async () => {
  const records = Array.from({ length: 111 }, (_, i) => {
    return record(`/app/${i}`);
  });
  const service = {
    TransferBatch: vi.fn(async (batch) => {
      return {
        records: batch.records.map((item) => {
          return { ...item, expectedRevision: '9' };
        }),
        existing: batch.records.length,
      };
    }),
  };
  const preview = await previewTransfer(
    service,
    { version: 1, operation: 'import', policy: 'overwrite', records },
    options(),
  );

  expect(preview).toMatchObject({ existing: 111, batches: 3 });
  expect(preview.records).toHaveLength(111);

  expect(
    service.TransferBatch.mock.calls.every(([batch]) => {
      return batch.dryRun && batch.records.length <= 50;
    }),
  ).toBe(true);
});

it('rejects tampered preview records and stops previewing on failure', async () => {
  const service = {
    TransferBatch: vi
      .fn()
      .mockResolvedValue({ records: [{ ...record('/unexpected'), expectedRevision: '0' }] }),
  };

  await expect(previewTransfer(service, { records: [record()] }, options())).rejects.toThrow(
    'did not match',
  );
});

it('applies sequential CAS batches with the exact per-batch confirmation', async () => {
  const records = Array.from({ length: 111 }, (_, i) => {
    return { ...record(`/app/${i}`), expectedRevision: '0' };
  });
  const service = { TransferBatch: vi.fn().mockResolvedValue({ applied: true, revision: '50' }) };
  const settings = options();
  const result = await applyTransfer(
    service,
    { version: 1, operation: 'import', policy: 'create', records },
    settings,
  );

  expect(result).toEqual({ confirmed: 111, revision: '50', batches: 3 });

  expect(
    service.TransferBatch.mock.calls.map(([batch]) => {
      return batch.confirmation;
    }),
  ).toEqual(['IMPORT 50', 'IMPORT 50', 'IMPORT 11']);

  expect(settings.onProgress.mock.calls).toEqual([[50], [100], [111]]);
});

it('reports confirmed partial completion and never submits later batches after failure', async () => {
  const records = Array.from({ length: 111 }, (_, i) => {
    return { ...record(`/app/${i}`), expectedRevision: '0' };
  });
  const service = {
    TransferBatch: vi
      .fn()
      .mockResolvedValueOnce({ applied: true, revision: '50' })
      .mockRejectedValueOnce(new Error('connection lost')),
  };

  await expect(applyTransfer(service, { operation: 'import', records }, options())).rejects.toThrow(
    '50 / 111 operations confirmed committed',
  );

  expect(service.TransferBatch).toHaveBeenCalledTimes(2);
});

it('stops after cancellation without submitting another batch', async () => {
  const abort = new AbortController();
  const records = Array.from({ length: 51 }, (_, i) => {
    return { ...record(`/app/${i}`), expectedRevision: '0' };
  });
  const service = { TransferBatch: vi.fn().mockResolvedValue({ applied: true, revision: '1' }) };

  await expect(
    applyTransfer(
      service,
      { operation: 'delete', records },
      {
        signal: abort.signal,
        onProgress: () => {
          abort.abort();
        },
      },
    ),
  ).rejects.toThrow('50 / 51 operations confirmed committed');

  expect(service.TransferBatch).toHaveBeenCalledTimes(1);
});
