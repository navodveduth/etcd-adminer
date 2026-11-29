import { describe, it, expect, vi } from 'vitest';
import { Session, SessionStore, recordAuthentication, isValidProfileName } from './session';

describe('SessionStore', () => {
  it('tolerates empty, corrupt, and invalid saved profiles', () => {
    for (const value of ['', '{bad', 'null', '[]', '{"bad":{}}']) {
      localStorage.setItem('sessions', value);

      const store = new SessionStore();

      expect(store.GetAll()).toEqual({});
      expect(store.GetActiveSession()).toBeUndefined();
      expect(store.Get('missing')).toBeUndefined();
    }
  });

  it('creates, selects, and removes profiles, including special names', () => {
    const store = new SessionStore();
    const first = new Session('__proto__', 'one', [], 'alice', 'secret');
    const second = new Session('second', 'two', [], 'bob', 'secret');

    store.Add(first);
    store.Add(second);
    expect(store.SetActiveSession(first)).toBe(true);
    expect(store.GetActiveSession().Name).toBe('__proto__');
    store.SetActiveSession(second);
    expect(store.Get('__proto__').isActive).toBe(false);
    store.Delete(second);
    expect(store.GetActiveSession()).toBeUndefined();
    expect(store.SetActiveSession(second)).toBe(false);
  });

  it('persists metadata only and clears credentials on disconnect', () => {
    const store = new SessionStore();
    const profile = new Session('private', 'backend', [], 'alice', 'never-persist-this');

    store.Add(profile);
    store.SetActiveSession(profile);
    expect(localStorage.getItem('sessions')).not.toContain('never-persist-this');
    expect(localStorage.getItem('sessions')).not.toContain('Password');
    expect(store.GetActiveSession().Password).toBe('never-persist-this');
    expect(store.GetAll().private).not.toHaveProperty('Password');
    store.DisconnectAll();
    expect(store.GetActiveSession()).toBeUndefined();
    expect(store.Get('private')).not.toHaveProperty('Password');
  });

  it('scrubs legacy stored passwords and requires reauthentication', () => {
    localStorage.setItem(
      'sessions',
      JSON.stringify({
        legacy: {
          Name: 'legacy',
          BackEnd: 'backend',
          UserName: 'alice',
          Password: 'legacy-secret',
          isActive: true,
        },
      }),
    );

    const store = new SessionStore();

    expect(store.GetActiveSession()).toBeUndefined();
    expect(store.GetAll().legacy.isActive).toBe(false);
    expect(localStorage.getItem('sessions')).not.toContain('legacy-secret');
    expect(store.SetActiveSession({ Name: 'legacy' })).toBe(false);
  });

  it('requires reauthentication after a fresh module/tab lifecycle', async () => {
    const store = new SessionStore();
    const profile = new Session('reload', 'backend', [], 'alice', 'ephemeral');

    store.Add(profile);
    store.SetActiveSession(profile);
    vi.resetModules();

    const { SessionStore: ReloadedStore } = await import('./session');

    expect(new ReloadedStore().GetActiveSession()).toBeUndefined();
  });

  it('keeps remembered passwords out of memory profiles/storage and reconfirms references after reload', async () => {
    const store = new SessionStore();
    const info = {
      id: 'public-reference',
      profile: 'remembered',
      backend: 'prod',
      user: 'alice',
      expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
    };

    recordAuthentication('remembered', info);
    store.Add(new Session('remembered', 'prod', [], 'alice', 'never-store-me'));
    store.SetActiveSession({ Name: 'remembered' });
    expect(store.GetActiveSession().Authenticated).toBe(true);
    expect(store.GetActiveSession()).not.toHaveProperty('Password');
    expect(localStorage.getItem('sessions')).not.toContain('never-store-me');
    expect(localStorage.getItem('sessions')).not.toContain('Password');
    vi.resetModules();

    const { SessionStore: ReloadedStore } = await import('./session');
    const reloaded = new ReloadedStore();

    expect(reloaded.GetActiveSession()).toBeUndefined();
    reloaded.RestoreRemembered([info]);
    expect(reloaded.GetActiveSession().SessionID).toBe(info.id);
    expect(reloaded.GetActiveSession()).not.toHaveProperty('Password');
    reloaded.RestoreRemembered([]);
    expect(reloaded.GetActiveSession()).toBeUndefined();
  });

  it('rejects forged metadata, other identities and expired remembered references', () => {
    const store = new SessionStore();
    const info = {
      id: 'reference',
      profile: 'saved',
      backend: 'prod',
      user: 'alice',
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    };

    localStorage.setItem(
      'sessions',
      JSON.stringify({
        saved: {
          Name: 'saved',
          BackEnd: 'prod',
          UserName: 'root',
          SessionID: info.id,
          isActive: true,
        },
      }),
    );

    store.RestoreRemembered([info]);
    expect(store.Get('saved').Authenticated).toBe(false);

    localStorage.setItem(
      'sessions',
      JSON.stringify({
        saved: {
          Name: 'saved',
          BackEnd: 'prod',
          UserName: 'alice',
          SessionID: info.id,
          isActive: true,
        },
      }),
    );

    expect(store.Get('saved').Authenticated).toBe(true);
    store.RestoreRemembered([{ ...info, expiresAt: new Date(Date.now() - 1).toISOString() }]);
    expect(store.GetActiveSession()).toBeUndefined();
  });

  it('repairs blank and overlong legacy names without losing connection metadata or another profile', () => {
    localStorage.setItem(
      'sessions',
      JSON.stringify({
        '': {
          Name: '',
          BackEnd: 'DEV',
          UserName: 'driver-writer',
          Endpoints: ['http://dev:2379'],
          SessionID: 'stale',
          isActive: true,
        },
        'Recovered connection': {
          Name: 'Recovered connection',
          BackEnd: 'PROD',
          UserName: 'bob',
          Endpoints: ['https://prod:2379'],
        },
        ['x'.repeat(513)]: {
          Name: 'x'.repeat(513),
          BackEnd: 'STAGE',
          UserName: 'alice',
          Endpoints: [],
        },
      }),
    );

    const store = new SessionStore();
    const profiles = store.GetAll();

    expect(profiles['Recovered connection']).toMatchObject({ BackEnd: 'PROD', UserName: 'bob' });

    expect(profiles['Recovered connection 2']).toMatchObject({
      BackEnd: 'DEV',
      UserName: 'driver-writer',
      Endpoints: ['http://dev:2379'],
      RecoveredProfile: true,
      Authenticated: false,
      isActive: false,
    });

    expect(profiles['Recovered connection 2']).not.toHaveProperty('SessionID');

    expect(profiles['Recovered connection 3']).toMatchObject({
      BackEnd: 'STAGE',
      UserName: 'alice',
      Authenticated: false,
    });

    expect(store.GetAll()).toEqual(profiles);
    expect(Object.hasOwn(JSON.parse(localStorage.getItem('sessions')), '')).toBe(false);
    expect(store.GetActiveSession()).toBeUndefined();
  });

  it('uses UTF-8 byte bounds for profile names and rejects new invalid names before saving', () => {
    expect(isValidProfileName('a'.repeat(512))).toBe(true);
    expect(isValidProfileName('日'.repeat(170))).toBe(true);
    expect(isValidProfileName('日'.repeat(171))).toBe(false);
    expect(isValidProfileName('  ')).toBe(false);
    expect(isValidProfileName('\uD800')).toBe(false);

    const store = new SessionStore();

    expect(() => {
      store.Add(new Session('', 'DEV', [], 'alice', 'secret'));
    }).toThrow('512 UTF-8 bytes');

    expect(store.GetAll()).toEqual({});
  });
});
