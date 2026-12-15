import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import Connection from './connection';
import { SessionStore } from '../../storage/session';

const { authenticate } = vi.hoisted(() => {
  return { authenticate: vi.fn() };
});

beforeEach(() => {
  authenticate.mockReset().mockResolvedValue(true);
});

vi.mock('../../data/service', () => {
  return {
    default: class {
      TestConnection = authenticate;
      Logout = async () => {};
    },
  };
});

it('reauthenticates saved metadata without storing the password and supports disconnect', async () => {
  const user = userEvent.setup();

  authenticate.mockResolvedValue(true);

  const store = new SessionStore();

  store.Add({ Name: 'saved', BackEnd: 'cluster', Endpoints: [], UserName: 'alice' });

  render(
    <MemoryRouter>
      <Connection />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'Open workspace' }));

  const username = screen.getByLabelText('Username');

  expect(
    screen.queryByRole('checkbox', { name: 'Remember login for 7 days' }),
  ).not.toBeInTheDocument();

  expect(username).toHaveValue('alice');
  expect(username).toHaveAttribute('name', 'username');
  expect(username).toHaveAttribute('autocomplete', 'username');
  expect(username).toHaveAttribute('readonly');
  expect(screen.queryByText(/Use your browser password manager/)).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Edit / repair connection' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Password')).toHaveAttribute('name', 'password');
  expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password');
  expect(username.closest('form')).toHaveAttribute('autocomplete', 'on');
  await user.type(screen.getByLabelText('Password'), 'ephemeral-password');
  await user.click(screen.getByRole('button', { name: 'Authenticate' }));

  await waitFor(() => {
    return expect(store.GetActiveSession()?.UserName).toBe('alice');
  });

  expect(authenticate).toHaveBeenCalledWith(
    'alice',
    'ephemeral-password',
    'cluster',
    expect.any(AbortSignal),
    { profile: 'saved', remember: true },
  );

  expect(localStorage.getItem('sessions')).not.toContain('ephemeral-password');
  await user.click(await screen.findByRole('button', { name: 'Disconnect all' }));

  await user.click(
    within(screen.getByRole('dialog', { name: 'Disconnect all connections?' })).getByRole(
      'button',
      { name: 'Disconnect all' },
    ),
  );

  await waitFor(() => {
    return expect(store.GetActiveSession()).toBeUndefined();
  });
});

it('shows searchable profile cards with a safe actions menu', async () => {
  const user = userEvent.setup();
  const store = new SessionStore();

  store.Add({
    Name: 'Development',
    BackEnd: 'DEV',
    Endpoints: ['http://dev:2379'],
    UserName: 'alice',
  });

  store.Add({
    Name: 'Production',
    BackEnd: 'PROD',
    Endpoints: ['https://prod:2379'],
    UserName: 'bob',
  });

  render(
    <MemoryRouter>
      <Connection />
    </MemoryRouter>,
  );

  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(screen.queryByText('Saved profile')).not.toBeInTheDocument();
  expect(screen.queryByRole('table')).not.toBeInTheDocument();

  const card = screen.getByRole('article', { name: 'Development' });

  expect(within(card).getByText('http://dev:2379')).toBeInTheDocument();
  await user.click(within(card).getByRole('button', { name: 'Actions for Development' }));

  expect(screen.getByRole('menuitem', { name: 'Edit / diagnose' })).toHaveAttribute(
    'href',
    '/connection/new?edit=Development',
  );

  await user.click(screen.getByRole('menuitem', { name: 'Delete profile', exact: true }));
  expect(store.Get('Development')).toBeDefined();
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

  await waitFor(() => {
    return expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  await user.type(screen.getByLabelText('Search connections'), 'bob');
  expect(screen.queryByRole('article', { name: 'Development' })).not.toBeInTheDocument();
  expect(screen.getByRole('article', { name: 'Production' })).toBeInTheDocument();
});

it('automatically recovers an unnamed legacy profile and reauthenticates it without deleting connection details', async () => {
  localStorage.setItem(
    'sessions',
    JSON.stringify({
      '': {
        Name: '',
        BackEnd: 'DEV-ETCD',
        UserName: 'driver-writer',
        Endpoints: ['http://dev:2379'],
        isActive: true,
      },
    }),
  );

  const user = userEvent.setup();

  render(
    <MemoryRouter>
      <Connection />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'Open workspace' }));
  expect(await screen.findByText(/repaired automatically/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Edit / repair connection' })).toBeInTheDocument();
  expect(screen.getByLabelText('Username')).toHaveValue('driver-writer');
  await user.type(screen.getByLabelText('Password'), 'fresh-secret');
  await user.click(screen.getByRole('button', { name: 'Authenticate', exact: true }));

  await waitFor(() => {
    expect(new SessionStore().GetActiveSession()?.Name).toBe('Recovered connection');
  });

  expect(authenticate).toHaveBeenCalledWith(
    'driver-writer',
    'fresh-secret',
    'DEV-ETCD',
    expect.any(AbortSignal),
    { profile: 'Recovered connection', remember: true },
  );

  expect(new SessionStore().Get('Recovered connection')).not.toHaveProperty('RecoveredProfile');
  expect(localStorage.getItem('sessions')).not.toContain('fresh-secret');
});

it('keeps profiles on backend failures and offers a repair path instead of deleting or silently retargeting them', async () => {
  const store = new SessionStore();

  store.Add({
    Name: 'kept',
    BackEnd: 'missing-backend',
    UserName: 'alice',
    Endpoints: ['https://old:2379'],
  });

  authenticate.mockRejectedValue({ response: { status: 400, data: { code: 'invalid_backend' } } });

  const user = userEvent.setup();

  render(
    <MemoryRouter>
      <Connection />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'Open workspace' }));
  await user.type(screen.getByLabelText('Password'), 'fresh-secret');
  await user.click(screen.getByRole('button', { name: 'Authenticate', exact: true }));
  expect(await screen.findByText(/will not switch environments automatically/)).toBeInTheDocument();

  expect(screen.getByRole('link', { name: 'Edit / repair connection' })).toHaveAttribute(
    'href',
    '/connection/new?edit=kept',
  );

  expect(store.Get('kept')).toMatchObject({
    BackEnd: 'missing-backend',
    UserName: 'alice',
    Endpoints: ['https://old:2379'],
  });

  expect(authenticate).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
  await user.click(await screen.findByRole('button', { name: 'Open workspace' }));
  expect(screen.queryByRole('link', { name: 'Edit / repair connection' })).not.toBeInTheDocument();
});

it('does not erase a saved connection for timeouts or a rejected password', async () => {
  const store = new SessionStore();

  store.Add({ Name: 'kept', BackEnd: 'dev', UserName: 'alice', Endpoints: [] });

  authenticate
    .mockRejectedValueOnce({ response: { status: 504, data: { code: 'timeout' } } })
    .mockResolvedValueOnce(false);

  const user = userEvent.setup();

  render(
    <MemoryRouter>
      <Connection />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'Open workspace' }));
  await user.type(screen.getByLabelText('Password'), 'try-again');
  await user.click(screen.getByRole('button', { name: 'Authenticate', exact: true }));
  expect(await screen.findByText(/not an invalid-password response/)).toBeInTheDocument();
  expect(store.Get('kept')).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Authenticate', exact: true }));

  expect(
    await screen.findByText(
      'Authentication failed. Check the username and password for this backend.',
    ),
  ).toBeInTheDocument();

  expect(store.Get('kept')).toBeDefined();
});
