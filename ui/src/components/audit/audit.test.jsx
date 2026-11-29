import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { DataServiceContext, WorkspaceActiveContext } from '../../data/context';
import AuditLog, { auditTargetLabel } from './audit';

function mount(service, active = true) {
  return render(
    <MemoryRouter initialEntries={['/audit?key=%2Fapp%2Fa']}>
      <DataServiceContext.Provider value={service}>
        <WorkspaceActiveContext.Provider value={active}>
          <AuditLog />
        </WorkspaceActiveContext.Provider>
      </DataServiceContext.Provider>
    </MemoryRouter>,
  );
}

it('loads exact-key audit records and paginates without losing filters', async () => {
  const service = {
    GetAudit: vi
      .fn()
      .mockResolvedValue({ enabled: true, items: [], hasMore: true, nextBeforeId: '42' }),
  };

  mount(service);

  await waitFor(() => {
    return expect(service.GetAudit).toHaveBeenCalledWith(
      { key: '/app/a', limit: 50 },
      expect.any(AbortSignal),
    );
  });

  const older = await screen.findByRole('button', { name: 'Older audit records' });

  await waitFor(() => {
    return expect(older).toBeEnabled();
  });

  service.GetAudit.mockResolvedValue({ enabled: true, items: [], hasMore: false });
  await userEvent.click(older);

  await waitFor(() => {
    return expect(service.GetAudit).toHaveBeenLastCalledWith(
      { key: '/app/a', limit: 50, beforeId: '42' },
      expect.any(AbortSignal),
    );
  });

  expect(await screen.findByText('No audit records match these filters.')).toBeInTheDocument();
});

it('makes no audit requests from an inactive workspace', () => {
  const service = { GetAudit: vi.fn() };

  mount(service, false);
  expect(service.GetAudit).not.toHaveBeenCalled();
});

it('explains denied root-role access', async () => {
  mount({ GetAudit: vi.fn().mockRejectedValue({ response: { status: 403 } }) });

  expect(
    await screen.findByText('Audit access requires the etcd root role for this backend.'),
  ).toBeInTheDocument();
});

it('labels exact UTF-8 and binary targets without replacing bytes', () => {
  expect(auditTargetLabel({ keyBase64: btoa('/app/a\n') })).toBe('"/app/a\\n"');
  expect(auditTargetLabel({ keyBase64: '/wA=' })).toBe('base64:/wA=');
});
