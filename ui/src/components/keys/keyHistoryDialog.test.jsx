import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import KeyHistoryDialog from './keyHistoryDialog';

const { history, copy } = vi.hoisted(() => {
  return { history: vi.fn(), copy: vi.fn() };
});

vi.mock('../../data/service', () => {
  return {
    default: class {
      GetKeyHistory = history;
    },
  };
});

vi.mock('../../data/clipboard', () => {
  return { copyText: copy };
});

const entry = (modRevision, value, encoding = 'utf8') => {
  return {
    modRevision,
    value,
    valueEncoding: encoding,
    version: '2',
    lease: '0',
  };
};

const page = (items, extra = {}) => {
  return {
    key: '/key',
    revision: '9007199254740995',
    items,
    hasMore: false,
    compacted: false,
    ...extra,
  };
};

const props = { open: true, onClose: vi.fn(), etcdKey: '/key', revision: '9007199254740995' };

beforeEach(() => {
  history.mockReset();
  copy.mockReset().mockResolvedValue(undefined);
});

it('reads previous values without editing or losing revision precision', async () => {
  const user = userEvent.setup();

  history.mockResolvedValue(page([entry('9007199254740993', 'previous'), entry('41', 'oldest')]));
  render(<KeyHistoryDialog {...props} />);
  expect(await screen.findByLabelText('Historical value')).toHaveTextContent('previous');

  expect(history).toHaveBeenCalledWith(
    { key: '/key', revision: '9007199254740995', limit: 10 },
    expect.any(AbortSignal),
  );

  expect(screen.queryByRole('button', { name: 'Save', exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /Revision 41/ }));
  expect(screen.getByLabelText('Historical value')).toHaveTextContent('oldest');
  await user.click(screen.getByRole('button', { name: 'Copy historical value' }));
  expect(copy).toHaveBeenCalledWith('oldest');
});

it('loads older pages using the pinned snapshot and preserves earlier values on error', async () => {
  const user = userEvent.setup();

  history
    .mockResolvedValueOnce(
      page([entry('90', 'previous')], { hasMore: true, nextBeforeRevision: '90' }),
    )
    .mockRejectedValueOnce({ response: { data: { message: 'Temporary failure' } } })
    .mockResolvedValueOnce(page([entry('10', 'oldest')]));

  render(<KeyHistoryDialog {...props} />);
  await screen.findByText('Revision 90');
  await user.click(screen.getByRole('button', { name: 'Load older revisions' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Temporary failure');
  expect(screen.getByLabelText('Historical value')).toHaveTextContent('previous');
  await user.click(screen.getByRole('button', { name: 'Retry history' }));
  await screen.findByText('Revision 10');

  expect(
    within(screen.getByRole('list', { name: 'Previous key revisions' })).getAllByRole('button'),
  ).toHaveLength(2);

  expect(history).toHaveBeenLastCalledWith(
    { key: '/key', revision: '9007199254740995', limit: 10, beforeRevision: '90' },
    expect.any(AbortSignal),
  );
});

it('reports compacted history without claiming there are no versions', async () => {
  history.mockResolvedValue(page([], { compacted: true }));
  render(<KeyHistoryDialog {...props} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('compacted');
  expect(screen.queryByRole('button', { name: 'Load older revisions' })).not.toBeInTheDocument();
});

it('shows empty and binary values without changing their representation', async () => {
  const user = userEvent.setup();

  history.mockResolvedValue(page([entry('20', ''), entry('10', '/wA=', 'base64')]));
  render(<KeyHistoryDialog {...props} />);
  expect(await screen.findByText('Empty value (0 bytes).')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /Revision 10/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('base64');
  expect(screen.getByLabelText('Historical value')).toHaveTextContent('/wA=');
});

it('aborts pending reads when closed', async () => {
  history.mockImplementation(() => {
    return new Promise(() => {});
  });

  const view = render(<KeyHistoryDialog {...props} />);

  await waitFor(() => {
    return expect(history).toHaveBeenCalled();
  });

  const signal = history.mock.calls[0][1];

  view.rerender(<KeyHistoryDialog {...props} open={false} />);
  expect(signal.aborted).toBe(true);
});

it('bounds retained dialog history instead of loading unlimited values', async () => {
  const user = userEvent.setup();
  let requested = 0;

  history.mockImplementation(async () => {
    const start = 1000 - requested++ * 20;

    return page(
      Array.from({ length: 20 }, (_, index) => {
        return entry(String(start - index), 'value');
      }),
      { hasMore: true, nextBeforeRevision: String(start - 19) },
    );
  });

  render(<KeyHistoryDialog {...props} />);
  await screen.findByText('Revision 1000');

  for (let count = 1; count < 5; count++) {
    await user.click(screen.getByRole('button', { name: 'Load older revisions' }));
    await screen.findByText(`Revision ${1000 - count * 20}`);
  }

  expect(await screen.findByRole('alert')).toHaveTextContent('History display limit reached');

  expect(
    within(screen.getByRole('list', { name: 'Previous key revisions' })).getAllByRole('button'),
  ).toHaveLength(100);

  expect(screen.queryByRole('button', { name: 'Load older revisions' })).not.toBeInTheDocument();
});
