import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import {
  Alert,
  Button,
  LinearProgress,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
  Stepper,
  Step,
  StepLabel,
  Tabs,
  Tab,
} from '@mui/material';
import { useDataService } from '../../data/context';
import { displayKey, encodeKey, TRANSFER_MAX_FILE_BYTES } from '../../data/transfer';
import {
  parseTransferFile,
  readTransferText,
  transferFileFormat,
  TRANSFER_FORMATS,
} from '../../data/transferFormats';
import { applyTransfer, exportAllRecords, previewTransfer } from '../../data/transferWorkflow';
import { useReadOnly } from '../../readOnly';
import { useWorkspaceActivity } from '../../data/activity';
import { DataTable, PageHeader, ReadOnlyNotice, Section } from '../shared/page';

export default function Transfer() {
  const service = useDataService();
  const readOnly = useReadOnly();
  const location = useLocation();
  const [operation, setOperation] = useState(location.state?.keys ? 'delete' : 'import');
  const [task, setTask] = useState(location.state?.keys ? 'delete' : 'import');
  const [records, setRecords] = useState(() => {
    return (location.state?.keys ?? []).map((key) => {
      return { keyBase64: encodeKey(key), valueBase64: '' };
    });
  });
  const [policy, setPolicy] = useState('create');
  const [preview, setPreview] = useState(null);
  const [previewPage, setPreviewPage] = useState(0);
  const [confirmation, setConfirmation] = useState('');
  const [prefix, setPrefix] = useState('');
  const [exportFormat, setExportFormat] = useState('json');
  const [importFormat, setImportFormat] = useState('auto');
  const [loadedFormat, setLoadedFormat] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [progress, setProgress] = useState('');

  useWorkspaceActivity('transfer', busy ? 'Transfer in progress' : '');

  const controller = useRef(null);
  const phase = useRef('');
  const confirmed = useRef(0);

  useEffect(() => {
    return () => {
      return controller.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!location.state?.keys) {
      return;
    }

    if (controller.current && !controller.current.signal.aborted) {
      setMessage({
        severity: 'warning',
        text: 'Selection changed. A previously submitted transaction may already have committed; inspect its keys before retrying.',
      });
    }

    controller.current?.abort();
    setBusy(false);
    setOperation('delete');
    setTask('delete');
    setPreview(null);
    setConfirmation('');
    setLoadedFormat('');

    setRecords(
      location.state.keys.map((key) => {
        return { keyBase64: encodeKey(key), valueBase64: '' };
      }),
    );
  }, [location.key, location.state]);

  const invalidate = () => {
    setPreview(null);
    setPreviewPage(0);
    setConfirmation('');
    setMessage(null);
  };

  const run = async (action, kind = 'preview') => {
    if (busy) {
      return;
    }

    const abort = new AbortController();

    controller.current = abort;
    phase.current = kind;
    confirmed.current = 0;
    setBusy(true);
    setMessage(null);
    setProgress('');

    try {
      await action(abort.signal);
    } catch (error) {
      if (!abort.signal.aborted) {
        setPreview(null);
        setConfirmation('');

        setMessage({
          severity: 'error',
          text:
            error.response?.data?.message ??
            error.message ??
            'Outcome could not be confirmed. Inspect keys and preview again before retrying.',
        });
      }
    } finally {
      if (!abort.signal.aborted) {
        setBusy(false);
      }

      if (controller.current === abort) {
        controller.current = null;
      }
    }
  };

  const cancel = () => {
    controller.current?.abort();
    setBusy(false);
    invalidate();

    setMessage({
      severity: 'warning',
      text:
        phase.current === 'apply'
          ? `Request cancelled. ${confirmed.current} operations confirmed committed; an in-flight batch may also have committed. No later batches will be submitted. Inspect keys and preview again before retrying.`
          : 'Request cancelled. No keys were changed and no incomplete export file was downloaded.',
    });
  };

  const batch = { version: 1, operation, policy, records };

  return (
    <Stack spacing={3}>
      <PageHeader
        title="Import, export & bulk delete"
        description="Export a whole readable prefix in one file or preview an import. Each applied batch is atomic; a large import is not one transaction."
      />
      {readOnly && (
        <ReadOnlyNotice message="View only. Export is available; importing and deleting keys are disabled." />
      )}
      <Tabs
        value={task}
        onChange={(_event, value) => {
          setTask(value);

          if (value !== 'export') {
            setOperation(value);
          }

          invalidate();
        }}
        aria-label="Transfer task"
        variant="fullWidth"
      >
        <Tab label="Import" value="import" disabled={busy} />
        <Tab label="Export" value="export" disabled={busy} />
        <Tab label="Bulk delete" value="delete" disabled={busy} />
      </Tabs>
      <Alert severity="info">
        Logical JSON, YAML or .out transfer, not a cluster snapshot. Text keys and values use
        readable strings; JSON/YAML binary fields use an explicit base64 fallback, while .out is
        text-only. Revisions and lease IDs are not restored. Overwrites preserve an existing key's
        lease; new keys have no lease.
      </Alert>
      {message && (
        <Alert severity={message.severity} role="status">
          {message.text}
        </Alert>
      )}
      {busy && (
        <Stack spacing={1}>
          <LinearProgress aria-label="Transfer in progress" />
          {progress && <Typography role="status">{progress}</Typography>}
          <Button onClick={cancel}>Cancel request</Button>
        </Stack>
      )}
      {task === 'export' && (
        <Section
          title="Export readable keys"
          description="Logical transfer files, not disaster-recovery snapshots. Keep exported secrets secure."
        >
          <Stack spacing={2}>
            <TextField
              label="Export prefix (blank = all readable keys)"
              value={prefix}
              disabled={busy}
              onChange={(event) => {
                setPrefix(event.target.value);
                setMessage(null);
              }}
            />
            <TextField
              select
              label="Export format"
              value={exportFormat}
              disabled={busy}
              onChange={(event) => {
                setExportFormat(event.target.value);
                setMessage(null);
              }}
            >
              {Object.entries(TRANSFER_FORMATS).map(([value, format]) => {
                return (
                  <MenuItem key={value} value={value}>
                    {format.label}
                  </MenuItem>
                );
              })}
            </TextField>
            <Typography variant="body2">
              Download all readable keys matching this byte prefix in one file. Pages are fetched
              automatically at one snapshot revision, up to 10,000 keys / 32 MiB and 1,000 pages.
              Narrow the prefix for larger exports. Use a trailing slash for folder-only matching.
              Files contain secrets—store them securely.
            </Typography>
            {exportFormat === 'yaml' && (
              <Alert severity="info">
                YAML uses a list of key/value records. Multiline values use literal blocks (value:
                |), with chomping indicators to preserve exact trailing newlines. Binary fields
                retain base64 fallback.
              </Alert>
            )}
            {exportFormat === 'out' && (
              <Alert severity="warning">
                .out writes each /absolute/key on its own line, followed by its raw value until the
                next key line. Binary fields, multiline keys and values with a line starting with /
                cannot be exported safely in this format. Use YAML or JSON for those records.
              </Alert>
            )}
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => {
                return run(async (signal) => {
                  const data = await exportAllRecords(service, prefix, {
                    signal,
                    format: exportFormat,
                    onProgress: setProgress,
                  });

                  if (signal.aborted) {
                    return;
                  }

                  const format = TRANSFER_FORMATS[exportFormat];
                  const blob = new Blob([data.text], { type: format.contentType });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');

                  link.href = url;
                  link.download = `etcd-export-${data.revision}.${format.extension}`;
                  link.click();

                  setTimeout(() => {
                    return URL.revokeObjectURL(url);
                  }, 1000);

                  setMessage({
                    severity: 'success',
                    text: `${data.count} records downloaded in one file at revision ${data.revision}. Export complete (${data.pages} pages fetched automatically).`,
                  });
                }, 'export');
              }}
            >
              Export all under this prefix
            </Button>
          </Stack>
        </Section>
      )}
      {task !== 'export' && (
        <Section
          title={
            task === 'delete' ? 'Review exact keys for deletion' : 'Preview before importing values'
          }
          description="Choose a file or use exact keys selected in the browser. Validate again whenever the operation or conflict policy changes."
        >
          <Stack spacing={2}>
            <Stepper activeStep={preview ? 2 : records.length ? 1 : 0} alternativeLabel>
              {['Select keys', 'Validate & preview', 'Confirm & apply'].map((label) => {
                return (
                  <Step key={label}>
                    <StepLabel>{label}</StepLabel>
                  </Step>
                );
              })}
            </Stepper>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
              <TextField
                select
                label="Conflict policy"
                value={policy}
                disabled={busy || readOnly || operation === 'delete'}
                onChange={(event) => {
                  setPolicy(event.target.value);
                  invalidate();
                }}
                sx={{ minWidth: 200 }}
              >
                <MenuItem value="create">Create only</MenuItem>
                <MenuItem value="overwrite">Allow overwrites</MenuItem>
              </TextField>
              <TextField
                select
                label="Import file format"
                value={importFormat}
                disabled={busy || readOnly}
                onChange={(event) => {
                  setImportFormat(event.target.value);
                  setLoadedFormat('');
                  setRecords([]);
                  invalidate();
                }}
                sx={{ minWidth: 200 }}
              >
                <MenuItem value="auto">Auto (file extension)</MenuItem>
                {Object.entries(TRANSFER_FORMATS).map(([value, format]) => {
                  return (
                    <MenuItem key={value} value={value}>
                      {format.label}
                    </MenuItem>
                  );
                })}
              </TextField>
              <Button component="label" disabled={busy || readOnly}>
                Choose JSON, YAML or .out file
                <input
                  type="file"
                  accept="application/json,application/yaml,text/yaml,text/plain,.json,.yaml,.yml,.out"
                  disabled={busy || readOnly}
                  hidden
                  onChange={async (event) => {
                    const file = event.target.files?.[0];

                    event.target.value = '';

                    if (!file) {
                      return;
                    }

                    invalidate();

                    setRecords([]);
                    setLoadedFormat('');

                    await run(async (signal) => {
                      if (file.size > TRANSFER_MAX_FILE_BYTES) {
                        throw new Error('File exceeds 32 MiB.');
                      }

                      const text = await readTransferText(file);
                      const format =
                        importFormat === 'auto' ? transferFileFormat(file.name) : importFormat;

                      if (!signal.aborted) {
                        setRecords(parseTransferFile(text, format));
                        setLoadedFormat(format);
                      }
                    }, 'file');
                  }}
                />
              </Button>
            </Stack>
            <Typography variant="body2">
              {records.length} exact keys selected. Files support up to 10,000 keys / 32 MiB, with
              values up to 128 KiB each. Preview needs read access; mutations also require write
              access. Large transfers run sequentially in batches of at most 50 keys / 768 KiB; they
              stop on the first failure and are not globally atomic.
            </Typography>
            {task === 'import' && (
              <Alert severity="info">
                Use plain strings, for example:{' '}
                <code>{'[{"key":"/system/common/example","value":"hello"}]'}</code>. Exported
                version-1 files and legacy keyBase64/valueBase64 records are also accepted. YAML
                accepts a list of key/value records; use value: | for embedded multiline YAML. Quote
                number/boolean values to keep them as strings. Nested value objects are not coerced.
                Each phase is limited to five minutes.
              </Alert>
            )}
            {(loadedFormat === 'out' || importFormat === 'out') && (
              <Alert severity="warning">
                Raw .out has no unambiguous value delimiter: every unindented line beginning with /
                is treated as a new key. Review every previewed key before confirming. Use JSON or
                YAML if values contain such lines. Exactly one separator newline is removed after
                each value; other value newlines are retained.
              </Alert>
            )}
            <Button
              disabled={busy || readOnly || !records.length}
              onClick={() => {
                return run(async (signal) => {
                  const result = await previewTransfer(service, batch, {
                    signal,
                    onProgress: setProgress,
                  });

                  if (!signal.aborted) {
                    setPreview(result);
                    setPreviewPage(0);
                    setConfirmation('');
                  }
                });
              }}
            >
              Validate & preview
            </Button>
            {preview && (
              <>
                <Alert severity={operation === 'delete' || preview.existing ? 'warning' : 'info'}>
                  {preview.existing} existing keys; {records.length - preview.existing} absent.{' '}
                  {operation === 'delete'
                    ? 'Only these exact keys will be deleted; descendants are not included.'
                    : policy === 'create' && preview.existing
                      ? 'Create-only conflicts: select overwrite and preview again, or change the file.'
                      : 'Review the keys below. Existing values may be replaced.'}{' '}
                  Preview does not reserve state. {preview.batches} atomic batch(es) will be
                  submitted sequentially.
                </Alert>
                <DataTable aria-label="Scrollable transfer preview" sx={{ maxHeight: 300 }}>
                  <Table size="small" aria-label="Transfer preview">
                    <TableHead>
                      <TableRow>
                        <TableCell>Exact key</TableCell>
                        <TableCell>Current revision</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {preview.records
                        .slice(previewPage * 100, (previewPage + 1) * 100)
                        .map((record) => {
                          return (
                            <TableRow key={record.keyBase64}>
                              <TableCell sx={{ wordBreak: 'break-all' }}>
                                {displayKey(record.keyBase64)}
                              </TableCell>
                              <TableCell>
                                {record.expectedRevision === '0'
                                  ? 'Absent'
                                  : record.expectedRevision}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                    </TableBody>
                  </Table>
                </DataTable>
                {preview.records.length > 100 && (
                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems="center">
                    <Typography variant="body2">
                      Showing {previewPage * 100 + 1}–
                      {Math.min((previewPage + 1) * 100, preview.records.length)} of{' '}
                      {preview.records.length} keys. Confirmation includes all keys.
                    </Typography>
                    <Button
                      disabled={busy || previewPage === 0}
                      onClick={() => {
                        setPreviewPage((page) => {
                          return page - 1;
                        });
                      }}
                    >
                      Previous preview keys
                    </Button>
                    <Button
                      disabled={busy || (previewPage + 1) * 100 >= preview.records.length}
                      onClick={() => {
                        setPreviewPage((page) => {
                          return page + 1;
                        });
                      }}
                    >
                      Next preview keys
                    </Button>
                  </Stack>
                )}
                <TextField
                  label={`Type ${operation.toUpperCase()} ${records.length} to confirm`}
                  value={confirmation}
                  disabled={busy || readOnly}
                  onChange={(event) => {
                    return setConfirmation(event.target.value);
                  }}
                />
                <Button
                  color={operation === 'delete' ? 'error' : 'primary'}
                  variant="contained"
                  disabled={
                    busy ||
                    readOnly ||
                    confirmation !== `${operation.toUpperCase()} ${records.length}` ||
                    (operation === 'import' && policy === 'create' && preview.existing > 0)
                  }
                  onClick={() => {
                    return run(async (signal) => {
                      const result = await applyTransfer(
                        service,
                        { ...batch, records: preview.records },
                        {
                          signal,
                          onProgress: (count) => {
                            confirmed.current = count;

                            if (!signal.aborted) {
                              setProgress(
                                `${count} / ${preview.records.length} operations confirmed committed.`,
                              );
                            }
                          },
                        },
                      );

                      if (!signal.aborted) {
                        setPreview(null);
                        setRecords([]);
                        setConfirmation('');

                        setMessage({
                          severity: 'success',
                          text:
                            result.batches === 1
                              ? `All ${result.confirmed} operations committed atomically at revision ${result.revision}.`
                              : `All ${result.confirmed} operations confirmed committed in ${result.batches} separate atomic batches. Last revision: ${result.revision}. The whole transfer was not one transaction.`,
                        });
                      }
                    }, 'apply');
                  }}
                >
                  {preview.batches === 1
                    ? 'Apply atomic batch'
                    : `Apply ${preview.batches} batches`}
                </Button>
              </>
            )}
          </Stack>
        </Section>
      )}
    </Stack>
  );
}
