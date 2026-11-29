import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import {
  Alert,
  AppBar,
  Box,
  Button,
  CircularProgress,
  Container,
  CssBaseline,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogActions,
  IconButton,
  Toolbar,
  Typography,
} from '@mui/material';
import Brightness4Icon from '@mui/icons-material/Brightness4';
import CloseIcon from '@mui/icons-material/Close';
import { EmptyState } from './components/shared/page';
import { MemoryRouter, Navigate, Route, Routes } from 'react-router-dom';
import DataService from './data/service';
import { RememberSessionsContext } from './data/context';
import { ReadOnlyContext } from './readOnly';
import { SessionStore } from './storage/session';
import Workspace from './workspaces';
import WorkspaceTabs from './components/layout/workspaceTabs';
import { WorkspaceActivity } from './data/activity';
import {
  LocationBridge,
  navigateBrowser,
  parseLocation,
  readNavigation,
  saveNavigation,
  useBrowserLocation,
  workspaceURL,
} from './navigation';
import Connection from './components/connections/connection';

const NewConnection = lazy(() => {
  return import('./components/connections/newConnection');
});
const About = lazy(() => {
  return import('./components/about');
});

function Shell({ mode, toggleMode }) {
  const browserLocation = useBrowserLocation();
  const route = parseLocation(browserLocation);
  const saved = useRef(readNavigation());
  const locations = useRef(saved.current.paths);

  if (route.kind === 'workspace' && !locations.current.has(route.profile)) {
    locations.current.set(route.profile, route.path);
  }

  const [connectionPageVersion, setConnectionPageVersion] = useState(0);
  const store = useMemo(() => {
    return new SessionStore();
  }, []);
  const [workspaces, setWorkspaces] = useState(() => {
    const names = [
      ...new Set([...saved.current.open, ...(route.kind === 'workspace' ? [route.profile] : [])]),
    ];

    return names
      .filter((name) => {
        return store.Get(name)?.Authenticated;
      })
      .slice(-4)
      .map((name, index) => {
        const profile = store.Get(name);

        return {
          id: `workspace-${index + 1}`,
          profile: { Name: profile.Name, BackEnd: profile.BackEnd, UserName: profile.UserName },
        };
      });
  });
  const [active, setActive] = useState('');
  const [notice, setNotice] = useState('');
  const [help, setHelp] = useState(false);
  const [closing, setClosing] = useState(null);
  const [activities, setActivities] = useState({});
  const workspaceIDs = useRef(new Set());
  // IDs only identify in-memory tabs, not credentials or persistent records.
  // A counter also works on HTTP origins without secure-context Web Crypto APIs.
  const nextWorkspaceID = useRef(workspaces.length);
  const selected =
    route.kind === 'workspace'
      ? workspaces.find((workspace) => {
          return workspace.profile.Name === route.profile;
        })
      : null;
  const page =
    route.kind === 'workspace' && selected
      ? 'workspace'
      : route.kind === 'about'
        ? 'about'
        : 'connection';

  const setPage = (value) => {
    if (value === 'workspace') {
      const workspace = workspaces.find((item) => {
        return item.id === active;
      });

      if (workspace) {
        navigateBrowser(
          workspaceURL(workspace.profile.Name, locations.current.get(workspace.profile.Name)),
        );
      }
    } else {
      navigateBrowser(value === 'about' ? '/about' : '/connection');
    }
  };

  const workspaceLocationChanged = useCallback((name, path, options) => {
    locations.current.set(name, path);

    if (options.active && !options.fromBrowser) {
      navigateBrowser(workspaceURL(name, path), { replace: options.replace });
    }
  }, []);
  const connectionLocationChanged = useCallback((path, options) => {
    if (!options.fromBrowser) {
      navigateBrowser(path, { replace: options.replace });
    }
  }, []);

  useEffect(() => {
    if (
      window.location.pathname === '/' &&
      parseLocation(saved.current.last).kind === 'workspace'
    ) {
      navigateBrowser(saved.current.last, { replace: true });
    }
  }, []);

  useEffect(() => {
    saveNavigation(
      workspaces.map((workspace) => {
        return workspace.profile.Name;
      }),
      locations.current,
      browserLocation,
    );
  }, [workspaces, browserLocation]);

  useEffect(() => {
    const reconcile = () => {
      setWorkspaces((current) => {
        return current.filter((workspace) => {
          return store.Get(workspace.profile.Name)?.Authenticated;
        });
      });

      setConnectionPageVersion((value) => {
        return value + 1;
      });
    };

    const expired = () => {
      setNotice(
        'This remembered login expired or was revoked. Reauthenticate to return to your page.',
      );

      reconcile();
    };

    const auditWarning = () => {
      return setNotice(
        'The audit outcome could not be finalized. A durable intent exists, but the etcd operation may already be committed. Inspect the audit log before retrying.',
      );
    };

    const changed = (event) => {
      if (event.key !== 'auth-revocation') {
        return;
      }

      try {
        store.ForgetRuntime(JSON.parse(event.newValue).profile);
        reconcile();
      } catch {
        /* Ignore malformed notifications. */
      }
    };

    window.addEventListener('adminer-session-expired', expired);
    window.addEventListener('adminer-audit-warning', auditWarning);
    window.addEventListener('storage', changed);

    return () => {
      window.removeEventListener('adminer-session-expired', expired);
      window.removeEventListener('adminer-audit-warning', auditWarning);
      window.removeEventListener('storage', changed);
    };
  }, [store]);

  workspaceIDs.current = new Set(
    workspaces.map((workspace) => {
      return workspace.id;
    }),
  );

  const activityChanged = useCallback((id, kind, label) => {
    if (!workspaceIDs.current.has(id)) {
      return;
    }

    setActivities((current) => {
      return current[id]?.[kind] === label
        ? current
        : { ...current, [id]: { ...current[id], [kind]: label } };
    });
  }, []);

  useEffect(() => {
    setActivities((current) => {
      const retained = Object.fromEntries(
        Object.entries(current).filter(([id]) => {
          return workspaceIDs.current.has(id);
        }),
      );

      return Object.keys(retained).length === Object.keys(current).length ? current : retained;
    });
  }, [workspaces]);

  useEffect(() => {
    if (page === 'workspace' && selected) {
      document.getElementById(`tab-${selected.id}`)?.focus();
    }
  }, [selected, page]);

  const managing = page !== 'workspace';

  const sessionChanged = ({ open = true, replaced } = {}) => {
    const profile = store.GetActiveSession();
    const retained = workspaces.filter(({ profile: previous }) => {
      if (previous.Name === replaced) {
        return false;
      }

      const current = store.Get(previous.Name);

      return (
        (current?.Authenticated || current?.Password !== undefined) &&
        current.BackEnd === previous.BackEnd &&
        current.UserName === previous.UserName
      );
    });

    if (!open) {
      setWorkspaces(retained);

      if (
        !retained.some((item) => {
          return item.id === active;
        })
      ) {
        setActive(retained[0]?.id ?? '');
      }

      return;
    }

    if (!profile) {
      setWorkspaces(retained);

      if (
        !retained.some((item) => {
          return item.id === active;
        })
      ) {
        setActive(retained[0]?.id ?? '');
      }

      return;
    }

    const existing = retained.find((item) => {
      return (
        item.profile.Name === profile.Name &&
        item.profile.BackEnd === profile.BackEnd &&
        item.profile.UserName === profile.UserName
      );
    });

    if (existing) {
      setActive(existing.id);
      setWorkspaces(retained);
    } else if (retained.length >= 4) {
      setNotice('Four workspaces are already open. Close one before opening another.');

      return;
    } else {
      const id = `workspace-${++nextWorkspaceID.current}`;

      setWorkspaces([
        ...retained,
        {
          id,
          profile: { Name: profile.Name, BackEnd: profile.BackEnd, UserName: profile.UserName },
        },
      ]);

      setActive(id);
    }

    navigateBrowser(workspaceURL(profile.Name, locations.current.get(profile.Name)));
  };

  const close = (id) => {
    setClosing(
      workspaces.find((item) => {
        return item.id === id;
      }) ?? null,
    );
  };

  const confirmClose = () => {
    const id = closing.id;
    const retained = workspaces.filter((item) => {
      return item.id !== id;
    });

    setWorkspaces(retained);

    if (active === id) {
      setActive(retained[0]?.id ?? '');
    }

    if (selected?.id === id) {
      navigateBrowser(
        retained.length
          ? workspaceURL(retained[0].profile.Name, locations.current.get(retained[0].profile.Name))
          : '/connection',
      );
    }

    setClosing(null);
  };

  useEffect(() => {
    const shortcuts = (event) => {
      if (event.key === 'F1') {
        event.preventDefault();
        setHelp(true);
      }

      if (event.altKey && !event.ctrlKey && /^[1-4]$/.test(event.key)) {
        const workspace = workspaces[Number(event.key) - 1];

        if (workspace) {
          event.preventDefault();
          setActive(workspace.id);

          navigateBrowser(
            workspaceURL(workspace.profile.Name, locations.current.get(workspace.profile.Name)),
          );
        }
      }
    };

    window.addEventListener('keydown', shortcuts);

    return () => {
      return window.removeEventListener('keydown', shortcuts);
    };
  }, [workspaces]);

  return (
    <>
      <Box
        component="a"
        href="#main-content"
        sx={{
          position: 'absolute',
          left: 8,
          top: -60,
          zIndex: 2000,
          '&:focus': { top: 8 },
          bgcolor: 'background.paper',
          p: 1,
        }}
      >
        Skip to main content
      </Box>
      <AppBar position="sticky" elevation={0}>
        <Toolbar
          sx={{
            gap: { xs: 0.5, sm: 2 },
            minHeight: 64,
            px: { xs: 1.5, sm: 3 },
            '& > .MuiButton-root': { minWidth: 0, px: { xs: 0.75, sm: 1 } },
          }}
        >
          <Box sx={{ flexGrow: 1, minWidth: 0 }}>
            <Button
              color="inherit"
              aria-label="ETCD Adminer — Connections"
              onClick={() => {
                setConnectionPageVersion((version) => {
                  return version + 1;
                });

                setPage('connection');
              }}
              sx={{ minWidth: 0, gap: 1.5, px: 0.5 }}
            >
              <Box
                component="img"
                src="/images/logo.svg"
                alt=""
                sx={{ width: { xs: 24, sm: 28 }, height: { xs: 24, sm: 28 }, flexShrink: 0 }}
              />
              <Typography
                variant="h6"
                component="span"
                sx={{ whiteSpace: 'nowrap', fontSize: { xs: 16, sm: 18 }, fontWeight: 600 }}
              >
                ETCD Adminer
              </Typography>
            </Button>
          </Box>
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              return setPage('about');
            }}
          >
            About
          </Button>
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              return setHelp(true);
            }}
          >
            Shortcuts
          </Button>
          <IconButton
            color="inherit"
            aria-label={`Switch to ${mode === 'dark' ? 'light' : 'dark'} theme`}
            onClick={toggleMode}
          >
            <Brightness4Icon />
          </IconButton>
        </Toolbar>
      </AppBar>
      <Container
        component="main"
        id="main-content"
        tabIndex={-1}
        maxWidth={false}
        sx={{ py: { xs: 2, sm: 3 }, px: { xs: 2, sm: 3, xl: 4 }, minWidth: 0, outline: 'none' }}
      >
        {(workspaces.length > 0 || page !== 'connection') && (
          <WorkspaceTabs
            workspaces={workspaces}
            activities={activities}
            active={managing ? '' : (selected?.id ?? '')}
            onChange={(id) => {
              setActive(id);

              const workspace = workspaces.find((item) => {
                return item.id === id;
              });

              if (workspace) {
                navigateBrowser(
                  workspaceURL(
                    workspace.profile.Name,
                    locations.current.get(workspace.profile.Name),
                  ),
                );
              }
            }}
            onClose={close}
            onConnections={() => {
              return setPage('connection');
            }}
          />
        )}
        {notice && (
          <Alert
            severity="warning"
            onClose={() => {
              return setNotice('');
            }}
            sx={{ mb: 2 }}
          >
            {notice}
          </Alert>
        )}
        <Suspense fallback={<CircularProgress aria-label="Loading page" />}>
          {page === 'connection' && (
            <MemoryRouter
              key={connectionPageVersion}
              initialEntries={[route.kind === 'connection' ? route.path : '/connection']}
            >
              {route.kind === 'connection' && (
                <LocationBridge externalPath={route.path} onChange={connectionLocationChanged} />
              )}
              {route.kind === 'workspace' && (
                <Alert severity="info" sx={{ mb: 2 }}>
                  Authenticate {route.profile} to return to the requested page. Passwords are never
                  stored in browser storage.
                </Alert>
              )}
              <Routes>
                <Route
                  path="/connection"
                  element={
                    <Connection
                      onSessionChange={sessionChanged}
                      initialProfile={route.kind === 'workspace' ? route.profile : undefined}
                    />
                  }
                />
                <Route
                  path="/connection/new"
                  element={<NewConnection forceRefreshNav={sessionChanged} />}
                />
                <Route path="*" element={<Navigate to="/connection" replace />} />
              </Routes>
            </MemoryRouter>
          )}
          {page === 'about' && <About />}
          {page === 'workspace' && !workspaces.length && (
            <EmptyState
              title="No open workspaces"
              description="Open a saved connection to browse keys and manage your cluster."
              action={
                <Button
                  variant="contained"
                  onClick={() => {
                    return setPage('connection');
                  }}
                >
                  Open a connection
                </Button>
              }
            />
          )}
        </Suspense>
        {workspaces.map((workspace) => {
          return (
            <Box
              key={workspace.id}
              id={`panel-${workspace.id}`}
              role="tabpanel"
              aria-labelledby={`tab-${workspace.id}`}
              hidden={managing || selected?.id !== workspace.id}
            >
              <WorkspaceActivity id={workspace.id} onChange={activityChanged}>
                <Workspace
                  profile={workspace.profile}
                  active={!managing && selected?.id === workspace.id}
                  initialPath={locations.current.get(workspace.profile.Name) ?? '/keys'}
                  browserPath={
                    route.kind === 'workspace' && route.profile === workspace.profile.Name
                      ? route.path
                      : locations.current.get(workspace.profile.Name)
                  }
                  onLocationChange={(path, options) => {
                    return workspaceLocationChanged(workspace.profile.Name, path, options);
                  }}
                />
              </WorkspaceActivity>
            </Box>
          );
        })}
      </Container>
      <Dialog
        open={Boolean(closing)}
        onClose={() => {
          return setClosing(null);
        }}
        aria-labelledby="close-workspace-title"
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle id="close-workspace-title">
          Close {closing?.profile.Name} workspace?
        </DialogTitle>
        <DialogContent>
          <Typography sx={{ mb: 2 }}>
            Unsaved drafts will be discarded. Watches and automatic lease renewal in this workspace
            will stop.
          </Typography>
          <Alert severity="warning">
            Attached keys may expire after renewal stops. Closing does not revoke a lease or delete
            cluster keys directly.
          </Alert>
          {(activities[closing?.id]?.['duplicate-folder'] ||
            activities[closing?.id]?.transfer ||
            activities[closing?.id]?.['create-key']) && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              A key write, transfer or folder copy is in progress. Submitted requests may already
              have committed. Closing stops further requests, not committed writes. Inspect the
              destination before retrying; no rollback is performed.
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button
            autoFocus
            onClick={() => {
              return setClosing(null);
            }}
          >
            Keep workspace
          </Button>
          <Button color="error" onClick={confirmClose}>
            Close workspace
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog
        open={help}
        onClose={() => {
          return setHelp(false);
        }}
        aria-labelledby="shortcut-help"
      >
        <Box sx={{ position: 'relative' }}>
          <DialogTitle id="shortcut-help" sx={{ pr: 7 }}>
            Keyboard shortcuts
          </DialogTitle>
          <IconButton
            autoFocus
            aria-label="Close help"
            onClick={() => {
              return setHelp(false);
            }}
            sx={{ position: 'absolute', right: 12, top: 8 }}
          >
            <CloseIcon />
          </IconButton>
        </Box>
        <DialogContent>
          <Typography color="text.secondary" sx={{ mb: 2 }}>
            Shortcuts act on the focused page or selected workspace.
          </Typography>
          <Box
            component="dl"
            sx={{
              display: 'grid',
              gridTemplateColumns: 'auto 1fr',
              gap: 2,
              m: 0,
              '& dt': { fontFamily: 'monospace', fontSize: 13 },
              '& dd': { m: 0, fontSize: 14 },
            }}
          >
            <dt>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} + S</dt>
            <dd>Save the focused key editor</dd>
            <dt>Alt + F</dt>
            <dd>Focus key prefix search</dd>
            <dt>Alt + R</dt>
            <dd>Refresh key listing</dd>
            <dt>Alt + 1–4</dt>
            <dd>Switch workspace</dd>
            <dt>Shift + F10</dt>
            <dd>Open focused tree item menu</dd>
            <dt>F1 / Escape</dt>
            <dd>Open help / close dialog</dd>
          </Box>
        </DialogContent>
      </Dialog>
    </>
  );
}

export default function App() {
  const service = useMemo(() => {
    return new DataService();
  }, []);
  const [readOnly, setReadOnly] = useState(true);
  const [settingsError, setSettingsError] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const [rememberSessions, setRememberSessions] = useState(false);
  const [mode, setMode] = useState(() => {
    try {
      return localStorage.getItem('themeMode') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const theme = useMemo(() => {
    return createTheme({
      palette: {
        mode,
        primary: { main: mode === 'dark' ? '#90caf9' : '#1976d2' },
        background: {
          default: mode === 'dark' ? '#101721' : '#f4f7fb',
          paper: mode === 'dark' ? '#182230' : '#ffffff',
        },
      },
      shape: { borderRadius: 8 },
      typography: {
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        fontSize: 14,
        h4: { fontSize: '1.65rem' },
        h6: { fontSize: '1.05rem' },
        body1: { fontSize: '.9375rem', lineHeight: 1.6 },
      },
      components: {
        MuiPaper: {
          defaultProps: { elevation: 0 },
          styleOverrides: { root: { backgroundImage: 'none' } },
        },
        MuiTextField: { defaultProps: { size: 'small', variant: 'outlined' } },
        MuiButton: {
          defaultProps: { disableElevation: true },
          styleOverrides: { root: { textTransform: 'none', fontWeight: 550, minHeight: 36 } },
        },
        MuiTableCell: {
          styleOverrides: {
            head: { fontWeight: 600 },
            root: { paddingTop: 14, paddingBottom: 14 },
          },
        },
        MuiDialogActions: {
          styleOverrides: { root: { padding: '16px 24px', gap: 4, flexWrap: 'wrap' } },
        },
        MuiTabs: { styleOverrides: { indicator: { display: 'none' } } },
        MuiTab: {
          styleOverrides: {
            root: {
              textTransform: 'none',
              minHeight: 44,
              borderBottom: '2px solid transparent',
              '&.Mui-selected': {
                borderBottomColor: mode === 'dark' ? '#90caf9' : '#1976d2',
                fontWeight: 600,
              },
            },
          },
        },
      },
    });
  }, [mode]);

  useEffect(() => {
    const controller = new AbortController();
    const settingsRequest = service
      .GetConfig(controller.signal)
      .then((settings) => {
        if (!controller.signal.aborted) {
          setReadOnly(settings.readOnly !== false);
          setRememberSessions(settings.rememberSessions === true);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSettingsError(true);
        }
      });
    const sessionsRequest = service
      .GetSessions(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          new SessionStore().RestoreRemembered(data.connections);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          new SessionStore().RestoreRemembered([]);
        }
      });

    // Do not expose login while cookie support still has its default false
    // value: a fast sessions response must not turn an early login tab-only.
    Promise.allSettled([settingsRequest, sessionsRequest]).then(() => {
      if (!controller.signal.aborted) {
        setSessionReady(true);
      }
    });

    return () => {
      return controller.abort();
    };
  }, [service]);

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <ReadOnlyContext.Provider value={readOnly}>
        {readOnly && (
          <Alert severity={settingsError ? 'error' : 'info'}>
            {settingsError
              ? 'Could not load instance settings. Mutating controls are disabled.'
              : 'Read-only instance: mutations are disabled.'}
          </Alert>
        )}
        <RememberSessionsContext.Provider value={rememberSessions}>
          {sessionReady ? (
            <Shell
              mode={mode}
              toggleMode={() => {
                return setMode((previous) => {
                  const next = previous === 'dark' ? 'light' : 'dark';

                  try {
                    localStorage.setItem('themeMode', next);
                  } catch {
                    /* Memory-only preference. */
                  }

                  return next;
                });
              }}
            />
          ) : (
            <CircularProgress aria-label="Restoring session" />
          )}
        </RememberSessionsContext.Provider>
      </ReadOnlyContext.Provider>
    </ThemeProvider>
  );
}
