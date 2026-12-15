import { useEffect, useId, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  List,
  ListItemButton,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import { useDataService } from '../../data/context';
import { CopyValue, LoadingState } from '../shared/page';
import { copyText } from '../../data/clipboard';

export default function KeyHistoryDialog({ open, onClose, etcdKey, revision }) {
  const service = useDataService();
  const titleID = useId();
  const loaded = useRef([]);
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(null);
  const [before, setBefore] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [limited, setLimited] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }

    const controller = new AbortController();

    setLoading(true);
    setError('');

    service
      .GetKeyHistory(
        { key: etcdKey, revision, limit: 10, ...(before ? { beforeRevision: before } : {}) },
        controller.signal,
      )
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }

        if (
          !data ||
          data.key !== etcdKey ||
          data.revision !== revision ||
          !Array.isArray(data.items) ||
          data.items.length > 20 ||
          data.items.some((item) => {
            return (
              typeof item.value !== 'string' ||
              !['utf8', 'base64'].includes(item.valueEncoding) ||
              !/^[1-9]\d*$/.test(item.modRevision)
            );
          }) ||
          (data.hasMore &&
            (!/^[1-9]\d*$/.test(data.nextBeforeRevision) || data.nextBeforeRevision === before))
        ) {
          throw new Error('Invalid history response. Reload history to retry.');
        }

        const combined = before ? [...loaded.current] : [];
        const seen = new Set(
          combined.map((item) => {
            return item.modRevision;
          }),
        );
        const encoder = new TextEncoder();
        let bytes = combined.reduce((count, item) => {
          return count + encoder.encode(item.value).length;
        }, 0);
        let capped = false;

        for (const item of data.items) {
          if (seen.has(item.modRevision)) {
            continue;
          }

          const size = encoder.encode(item.value).length;

          if (combined.length >= 100 || bytes + size > 8 * 1024 * 1024) {
            capped = true;
            break;
          }

          combined.push(item);
          seen.add(item.modRevision);
          bytes += size;
        }

        capped ||= combined.length >= 100 && data.hasMore;
        loaded.current = combined;
        setItems(combined);
        setLimited(capped);
        setPage({ ...data, hasMore: data.hasMore && !capped });
      })
      .catch((failure) => {
        if (!controller.signal.aborted) {
          setError(
            failure.response?.data?.code === 'compacted_revision'
              ? 'This history snapshot has been compacted by etcd and can no longer be read.'
              : (failure.response?.data?.message ??
                  failure.message ??
                  'Could not read key history.'),
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      return controller.abort();
    };
  }, [open, service, etcdKey, revision, before, attempt]);

  const value = items[selected];

  return (
    <Dialog open={open} onClose={onClose} maxWidth="lg" fullWidth aria-labelledby={titleID}>
      <DialogTitle id={titleID}>Key history</DialogTitle>
      <DialogContent>
        <CopyValue value={etcdKey} label="history key" />
        <Typography variant="body2" color="text.secondary" sx={{ my: 1.5 }}>
          Read-only values before revision {revision}. Viewing history does not change the key or
          your draft. Only retained versions since this key was last created are available; etcd
          compaction removes older history.
        </Typography>
        {error && (
          <Alert
            severity="error"
            action={
              <Button
                disabled={loading}
                onClick={() => {
                  return setAttempt((current) => {
                    return current + 1;
                  });
                }}
              >
                Retry history
              </Button>
            }
            sx={{ mb: 2 }}
          >
            {error}
          </Alert>
        )}
        {page?.compacted && (
          <Alert severity="info" sx={{ mb: 2 }}>
            Older history has been compacted by etcd and is unavailable.
          </Alert>
        )}
        {limited && (
          <Alert severity="info" sx={{ mb: 2 }}>
            History display limit reached (100 versions or 8 MiB of text). Older entries are not
            loaded in this dialog.
          </Alert>
        )}
        {loading && <LoadingState label="Loading key history…" rows={1} />}
        {!loading && !error && items.length === 0 && (
          <Typography role="status">
            No previous retained values are available for this key.
          </Typography>
        )}
        {items.length > 0 && (
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} sx={{ minWidth: 0 }}>
            <List
              aria-label="Previous key revisions"
              sx={{ width: { md: 250 }, flexShrink: 0, maxHeight: 420, overflow: 'auto' }}
            >
              {items.map((item, index) => {
                return (
                  <ListItemButton
                    key={item.modRevision}
                    selected={selected === index}
                    onClick={() => {
                      setSelected(index);
                      setNotice('');
                    }}
                  >
                    <ListItemText
                      primary={`Revision ${item.modRevision}`}
                      secondary={`Version ${item.version} · Lease ${item.lease === '0' ? 'None' : item.lease}`}
                    />
                  </ListItemButton>
                );
              })}
            </List>
            {value && (
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography component="h3" variant="subtitle2">
                  Historical value · Revision {value.modRevision}
                </Typography>
                {value.valueEncoding === 'base64' && (
                  <Alert severity="info" sx={{ mt: 1 }}>
                    Binary value: displayed and copied as base64, not decoded text.
                  </Alert>
                )}
                {value.value === '' && (
                  <Typography variant="caption">Empty value (0 bytes).</Typography>
                )}
                <Box
                  component="pre"
                  tabIndex={0}
                  aria-label="Historical value"
                  sx={{
                    p: 2,
                    maxHeight: 360,
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                    bgcolor: 'action.hover',
                    borderRadius: 1,
                    fontSize: 13,
                  }}
                >
                  {value.value}
                </Box>
                <Button
                  onClick={async () => {
                    try {
                      await copyText(value.value);

                      setNotice(
                        'Historical value copied. It may contain secrets; keep it private.',
                      );
                    } catch {
                      setNotice(
                        'Clipboard unavailable. Select the historical value and copy manually.',
                      );
                    }
                  }}
                >
                  Copy historical value
                </Button>
                {notice && (
                  <Typography role="status" variant="caption" sx={{ display: 'block' }}>
                    {notice}
                  </Typography>
                )}
              </Box>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        {page?.hasMore && (
          <Button
            disabled={loading || Boolean(error)}
            onClick={() => {
              return setBefore(page.nextBeforeRevision);
            }}
          >
            Load older revisions
          </Button>
        )}
        <Button onClick={onClose}>Close history</Button>
      </DialogActions>
    </Dialog>
  );
}
