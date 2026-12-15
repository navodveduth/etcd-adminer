import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { ReadOnlyContext } from '../../readOnly';
import Transfer from './transfer';

const batch = vi.hoisted(() => {
  return vi.fn();
});

beforeEach(() => {
  batch.mockReset();
});

vi.mock('../../data/service', () => {
  return {
    default: class {
      TransferBatch = batch;
    },
  };
});

it('previews all selected keys and reports partial completion without submitting later batches', async () => {
  const user = userEvent.setup();
  let applied = 0;

  batch.mockImplementation(async (request) => {
    if (request.dryRun) {
      return {
        records: request.records.map((record) => {
          return { ...record, expectedRevision: '42' };
        }),
        existing: request.records.length,
      };
    }

    applied++;

    if (applied === 2) {
      throw new Error('connection lost');
    }

    return { applied: true, revision: '43' };
  });

  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: '/transfer',
          state: {
            keys: Array.from({ length: 111 }, (_, i) => {
              return `/key/${i}`;
            }),
          },
        },
      ]}
    >
      <Transfer />
    </MemoryRouter>,
  );

  await user.click(screen.getByRole('button', { name: 'Validate & preview' }));
  expect(await screen.findByRole('button', { name: 'Apply 3 batches' })).toBeDisabled();
  expect(batch).toHaveBeenCalledTimes(3);
  expect(applied).toBe(0);
  await user.click(screen.getByRole('button', { name: 'Next preview keys' }));
  expect(screen.getByText('/key/110')).toBeInTheDocument();
  expect(screen.queryByText('/key/0')).not.toBeInTheDocument();
  await user.type(screen.getByLabelText('Type DELETE 111 to confirm'), 'DELETE 111');
  await user.click(screen.getByRole('button', { name: 'Apply 3 batches' }));
  expect(await screen.findByText(/50 \/ 111 operations confirmed committed/)).toBeInTheDocument();
  expect(applied).toBe(2);
  expect(screen.queryByRole('button', { name: 'Apply 3 batches' })).not.toBeInTheDocument();
});

it('does not offer mutations in read-only mode', () => {
  render(
    <MemoryRouter initialEntries={[{ pathname: '/transfer', state: { keys: ['/a'] } }]}>
      <ReadOnlyContext.Provider value={true}>
        <Transfer />
      </ReadOnlyContext.Provider>
    </MemoryRouter>,
  );

  expect(screen.getByRole('button', { name: 'Validate & preview' })).toBeDisabled();

  expect(screen.getByRole('button', { name: 'Choose JSON, YAML or .out file' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );

  expect(document.querySelector('input[type="file"]')).toBeDisabled();
  expect(batch).not.toHaveBeenCalled();
});

it('requires a fresh preview and typed count before deleting selected exact keys', async () => {
  const user = userEvent.setup();

  batch
    .mockResolvedValueOnce({
      existing: 1,
      records: [{ keyBase64: 'L2E=', valueBase64: '', expectedRevision: '42' }],
    })
    .mockResolvedValueOnce({ applied: true, revision: '43' });

  render(
    <MemoryRouter initialEntries={[{ pathname: '/transfer', state: { keys: ['/a'] } }]}>
      <Transfer />
    </MemoryRouter>,
  );

  expect(screen.queryByRole('button', { name: 'Apply atomic batch' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Validate & preview' }));
  expect(await screen.findByRole('button', { name: 'Apply atomic batch' })).toBeDisabled();
  await user.type(screen.getByLabelText('Type DELETE 1 to confirm'), 'DELETE 1');
  await user.click(screen.getByRole('button', { name: 'Apply atomic batch' }));

  expect(
    await screen.findByText(/operations committed atomically at revision 43/),
  ).toBeInTheDocument();

  expect(batch.mock.calls[1][0]).toMatchObject({
    operation: 'delete',
    confirmation: 'DELETE 1',
    records: [{ expectedRevision: '42' }],
  });
});
