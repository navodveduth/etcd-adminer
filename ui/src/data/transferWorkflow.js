import {
  encodeKey,
  normalizeTransferRecords,
  readableTransferRecord,
  splitTransferBatches,
  TRANSFER_MAX_FILE_BYTES,
  TRANSFER_MAX_RECORDS,
} from './transfer';
import { formatTransferFile } from './transferFormats';

const MAX_EXPORT_PAGES = 1000;
const MAX_PHASE_MS = 5 * 60 * 1000;

function checkRunning(signal, started) {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (Date.now() - started > MAX_PHASE_MS) {
    throw new Error(
      'Transfer exceeded the five-minute phase limit. Narrow the prefix or split the file.',
    );
  }
}

export async function exportAllRecords(
  service,
  prefix,
  { signal, format = 'json', onProgress = () => {} },
) {
  const started = Date.now();
  const records = [];
  const seenKeys = new Set();
  const seenCursors = new Set();
  const prefixBytes = atob(encodeKey(prefix));
  let cursor = '';
  let revision;
  let pages = 0;
  let bytes = 0;

  do {
    checkRunning(signal, started);

    const page = await service.ExportPage({ prefix, cursor }, signal);

    checkRunning(signal, started);
    pages++;

    if (
      !page ||
      typeof page.revision !== 'string' ||
      !/^[1-9]\d*$/.test(page.revision) ||
      (revision && revision !== page.revision) ||
      typeof page.hasMore !== 'boolean' ||
      !Array.isArray(page.records) ||
      page.records.length > 20
    ) {
      throw new Error(
        'Invalid or changed export snapshot. No file was downloaded; restart export.',
      );
    }

    revision = page.revision;

    const normalized = normalizeTransferRecords(page.records, { allowEmpty: true });

    for (const record of normalized) {
      const key = atob(record.keyBase64);

      if (!key.startsWith(prefixBytes) || seenKeys.has(key)) {
        throw new Error('Export returned duplicate or out-of-prefix keys. No file was downloaded.');
      }

      const readable = readableTransferRecord(record);

      bytes += new TextEncoder().encode(JSON.stringify(readable)).length;
      seenKeys.add(key);
      records.push(readable);

      // The final pretty-printed envelope is also checked before download.
      if (records.length > TRANSFER_MAX_RECORDS || bytes > TRANSFER_MAX_FILE_BYTES) {
        throw new Error(
          'Export exceeds 10,000 keys / 32 MiB. Narrow the prefix; no file was downloaded.',
        );
      }
    }

    onProgress(
      `Read ${records.length} keys across ${pages} pages at snapshot revision ${revision}.`,
    );

    if (!page.hasMore) {
      break;
    }

    if (
      !normalized.length ||
      typeof page.nextCursor !== 'string' ||
      !page.nextCursor ||
      seenCursors.has(page.nextCursor) ||
      pages >= MAX_EXPORT_PAGES
    ) {
      throw new Error(
        'Invalid or excessive export continuation. Narrow the prefix; no file was downloaded.',
      );
    }

    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  } while (true);

  const text = formatTransferFile({ revision, records }, format);

  if (new TextEncoder().encode(text).length > TRANSFER_MAX_FILE_BYTES) {
    throw new Error('Export file exceeds 32 MiB. Narrow the prefix; no file was downloaded.');
  }

  return { text, revision, count: records.length, pages };
}

export async function previewTransfer(service, batch, { signal, onProgress = () => {} }) {
  const started = Date.now();
  const batches = splitTransferBatches(normalizeTransferRecords(batch.records));
  const records = [];
  let existing = 0;

  for (const chunk of batches) {
    checkRunning(signal, started);

    const result = await service.TransferBatch({ ...batch, records: chunk, dryRun: true }, signal);

    checkRunning(signal, started);

    if (
      !Array.isArray(result?.records) ||
      result.records.length !== chunk.length ||
      result.records.some((record, index) => {
        return (
          record.keyBase64 !== chunk[index].keyBase64 ||
          record.valueBase64 !== chunk[index].valueBase64 ||
          typeof record.expectedRevision !== 'string' ||
          !/^(0|[1-9]\d*)$/.test(record.expectedRevision) ||
          record.expectedRevision.length > 19 ||
          BigInt(record.expectedRevision) > 9223372036854775807n
        );
      })
    ) {
      throw new Error(
        'Preview did not match the selected records. Nothing was written; preview again.',
      );
    }

    existing += result.records.filter((record) => {
      return record.expectedRevision !== '0';
    }).length;

    records.push(...result.records);

    onProgress(
      `Previewed ${records.length} / ${batch.records.length} keys. Nothing has been written.`,
    );
  }

  return { records, existing, batches: batches.length };
}

export async function applyTransfer(service, batch, { signal, onProgress = () => {} }) {
  const started = Date.now();
  const batches = splitTransferBatches(batch.records);
  let confirmed = 0;
  let revision;

  for (const records of batches) {
    try {
      checkRunning(signal, started);

      const result = await service.TransferBatch(
        {
          ...batch,
          records,
          dryRun: false,
          confirmation: `${batch.operation.toUpperCase()} ${records.length}`,
        },
        signal,
      );

      if (!result?.applied) {
        throw new Error('No successful commit was acknowledged for this batch.');
      }

      confirmed += records.length;
      revision = result.revision;
      onProgress(confirmed);
      checkRunning(signal, started);
    } catch (error) {
      const detail = error.response?.data?.message ?? error.message ?? 'Request failed.';

      throw new Error(
        `${confirmed} / ${batch.records.length} operations confirmed committed. Stopped without submitting later batches. The last submitted batch may have committed if its response was lost. Inspect keys and preview again before retrying. ${detail}`,
      );
    }
  }

  return { confirmed, revision, batches: batches.length };
}
