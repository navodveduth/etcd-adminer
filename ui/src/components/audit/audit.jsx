import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { useSearchParams } from 'react-router-dom';
import { useDataService, useWorkspaceActive } from '../../data/context';
import { DataTable, ErrorState, LoadingState, PageHeader } from '../shared/page';

export function auditTargetLabel(target) {
  try {
    const bytes = Uint8Array.from(atob(target.keyBase64), (character) => {
      return character.charCodeAt(0);
    });

    try {
      return JSON.stringify(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      return `base64:${target.keyBase64}`;
    }
  } catch {
    return 'Invalid target metadata';
  }
}

const outcomeLabels = {
  committed: 'Committed',
  no_change: 'No change',
  conflict: 'Conflict · not applied',
  rejected: 'Rejected',
  unknown: 'Outcome unknown',
  pending_or_unknown: 'Pending / outcome unknown',
};
const actions = [
  'key.create',
  'key.update',
  'key.delete',
  'prefix.delete',
  'keys.import_create',
  'keys.import_overwrite',
  'keys.delete',
  'lease.revoke',
];

const initial = (key = '') => {
  return { key, user: '', action: '', outcome: '', from: '', to: '' };
};

export default function AuditLog() {
  const service = useDataService();
  const active = useWorkspaceActive();
  const [params] = useSearchParams();
  const requestedKey = params.get('key') ?? '';
  const lastRequestedKey = useRef(requestedKey);
  const [filters, setFilters] = useState(() => {
    return initial(requestedKey);
  });
  const [request, setRequest] = useState(() => {
    return {
      params: requestedKey ? { key: requestedKey } : {},
      sequence: 0,
    };
  });
  const [page, setPage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState({});

  useEffect(() => {
    if (lastRequestedKey.current === requestedKey) {
      return;
    }

    lastRequestedKey.current = requestedKey;
    setFilters(initial(requestedKey));

    setRequest((previous) => {
      return {
        params: requestedKey ? { key: requestedKey } : {},
        sequence: previous.sequence + 1,
      };
    });
  }, [requestedKey]);

  useEffect(() => {
    if (!active) {
      return;
    }

    const controller = new AbortController();

    setLoading(true);
    setError('');

    service
      .GetAudit({ ...request.params, limit: 50 }, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }

        if (
          !Array.isArray(data.items) ||
          data.items.length > 100 ||
          data.items.some((item) => {
            return !Array.isArray(item.targets) || item.targets.length > 50;
          }) ||
          (data.hasMore &&
            (!/^[1-9]\d*$/.test(data.nextBeforeId) ||
              data.nextBeforeId === request.params.beforeId))
        ) {
          throw new Error('Invalid audit response. Refresh to retry.');
        }

        setPage(data);
        setExpanded({});
      })
      .catch((failure) => {
        if (!controller.signal.aborted) {
          setPage(null);

          setError(
            failure.response?.status === 403
              ? 'Audit access requires the etcd root role for this backend.'
              : (failure.response?.data?.message ??
                  failure.message ??
                  'Could not load the audit log.'),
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
  }, [service, active, request]);

  const change = (field) => {
    return (event) => {
      return setFilters((previous) => {
        return { ...previous, [field]: event.target.value };
      });
    };
  };

  const apply = (event) => {
    event.preventDefault();

    try {
      const next = Object.fromEntries(
        Object.entries(filters)
          .filter(([, value]) => {
            return value !== '';
          })
          .map(([field, value]) => {
            return [field, ['from', 'to'].includes(field) ? new Date(value).toISOString() : value];
          }),
      );

      if (next.from && next.to && next.from > next.to) {
        throw new Error('The From date must not be later than To.');
      }

      setRequest((previous) => {
        return { params: next, sequence: previous.sequence + 1 };
      });
    } catch {
      setError('Provide a valid date range (From must not be later than To).');
    }
  };

  return (
    <Box>
      <PageHeader
        title="Audit log"
        description="Admin/root only · Changes submitted through this Adminer deployment"
        actions={
          <Button
            disabled={loading}
            onClick={() => {
              return setRequest((previous) => {
                return {
                  params: { ...previous.params, beforeId: undefined },
                  sequence: previous.sequence + 1,
                };
              });
            }}
          >
            Newest / refresh
          </Button>
        }
      />
      <Alert severity="info" sx={{ mb: 2 }}>
        Records contain verified etcd usernames and key metadata, never key values or passwords.
        Changes from other tools, automatic lease expiry and older activity are not captured. A
        shared etcd account cannot identify individual people. Pending/unknown does not prove
        success or failure.
      </Alert>
      <Box
        component="form"
        onSubmit={apply}
        sx={{
          mb: 2,
          display: 'grid',
          gap: 1.5,
          gridTemplateColumns: {
            xs: '1fr',
            sm: 'repeat(2, minmax(0,1fr))',
            xl: 'repeat(3,minmax(0,1fr))',
          },
        }}
      >
        <TextField
          label="Exact key (also matches prefix deletions)"
          value={filters.key}
          onChange={change('key')}
        />
        <TextField label="Etcd user" value={filters.user} onChange={change('user')} />
        <TextField select label="Action" value={filters.action} onChange={change('action')}>
          <MenuItem value="">All actions</MenuItem>
          {actions.map((action) => {
            return (
              <MenuItem key={action} value={action}>
                {action}
              </MenuItem>
            );
          })}
        </TextField>
        <TextField select label="Outcome" value={filters.outcome} onChange={change('outcome')}>
          <MenuItem value="">All outcomes</MenuItem>
          {Object.entries(outcomeLabels).map(([value, label]) => {
            return (
              <MenuItem key={value} value={value}>
                {label}
              </MenuItem>
            );
          })}
        </TextField>
        <TextField
          label="From (local time)"
          type="datetime-local"
          value={filters.from}
          onChange={change('from')}
          slotProps={{ inputLabel: { shrink: true } }}
        />
        <TextField
          label="To (local time)"
          type="datetime-local"
          value={filters.to}
          onChange={change('to')}
          slotProps={{ inputLabel: { shrink: true } }}
        />
        <Button type="submit" variant="outlined" disabled={loading}>
          Apply filters
        </Button>
      </Box>
      <ErrorState
        message={error}
        onRetry={() => {
          return setRequest((previous) => {
            return { ...previous, sequence: previous.sequence + 1 };
          });
        }}
      />
      {loading && <LoadingState label="Loading audit log…" />}
      {page?.enabled === false && (
        <Alert severity="info">
          Persistent auditing is disabled on this instance. An operator must configure audit storage
          and a writable persistent volume.
        </Alert>
      )}
      {page?.enabled && (
        <>
          <DataTable aria-label="Audit records">
            <Table size="small">
              <TableHead>
                <TableRow>
                  {[
                    'Time (UTC) / operation',
                    'Etcd user',
                    'Action / outcome',
                    'Target(s)',
                    'Revision / affected',
                    'Connected peer',
                  ].map((label) => {
                    return <TableCell key={label}>{label}</TableCell>;
                  })}
                </TableRow>
              </TableHead>
              <TableBody>
                {page.items.map((item) => {
                  return (
                    <TableRow key={item.id}>
                      <TableCell>
                        <Typography variant="body2">{item.time}</Typography>
                        <Typography
                          variant="caption"
                          component="code"
                          sx={{ overflowWrap: 'anywhere' }}
                        >
                          {item.operationId}
                        </Typography>
                      </TableCell>
                      <TableCell>{item.user}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{item.action}</Typography>
                        <Chip
                          size="small"
                          variant="outlined"
                          label={outcomeLabels[item.outcome] ?? item.outcome}
                          color={
                            item.outcome === 'committed'
                              ? 'success'
                              : item.outcome === 'rejected'
                                ? 'error'
                                : ['unknown', 'pending_or_unknown', 'conflict'].includes(
                                      item.outcome,
                                    )
                                  ? 'warning'
                                  : 'default'
                          }
                        />
                        {item.code && (
                          <Typography variant="caption" sx={{ display: 'block' }}>
                            {item.code}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell sx={{ minWidth: 200, maxWidth: 450 }}>
                        {item.targets.slice(0, expanded[item.id] ? 50 : 3).map((target, index) => {
                          return (
                            <Box key={index} sx={{ mb: 0.5 }}>
                              <Typography variant="caption">{target.scope}: </Typography>
                              <Typography
                                component="code"
                                variant="body2"
                                sx={{ overflowWrap: 'anywhere' }}
                              >
                                {auditTargetLabel(target)}
                              </Typography>
                            </Box>
                          );
                        })}
                        {item.targets.length > 3 && (
                          <Button
                            size="small"
                            onClick={() => {
                              return setExpanded((previous) => {
                                return {
                                  ...previous,
                                  [item.id]: !previous[item.id],
                                };
                              });
                            }}
                          >
                            {expanded[item.id]
                              ? 'Show fewer targets'
                              : `Show all ${item.targets.length} targets`}
                          </Button>
                        )}
                      </TableCell>
                      <TableCell>
                        <Typography component="code" variant="body2">
                          {item.revision || 'Unconfirmed'}
                        </Typography>
                        {item.affected !== undefined && item.affected !== '' && (
                          <Typography variant="caption" sx={{ display: 'block' }}>
                            Affected: {item.affected}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell>
                        {item.peer || 'Unavailable'}
                        <Typography variant="caption" sx={{ display: 'block' }}>
                          Direct peer, not forwarded client IP
                        </Typography>
                      </TableCell>
                    </TableRow>
                  );
                })}
                {!page.items.length && !loading && (
                  <TableRow>
                    <TableCell colSpan={6}>No audit records match these filters.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </DataTable>
          <Stack direction="row" sx={{ justifyContent: 'flex-end', mt: 2 }}>
            <Button
              disabled={loading || !page.hasMore}
              onClick={() => {
                return setRequest((previous) => {
                  return {
                    params: { ...previous.params, beforeId: page.nextBeforeId },
                    sequence: previous.sequence + 1,
                  };
                });
              }}
            >
              Older audit records
            </Button>
          </Stack>
        </>
      )}
    </Box>
  );
}
