import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveBearer,
  installKey,
  installKeyFromInstallation,
  HanzoFileInstallationStore,
} from '../src/install.js';
import type { Installation } from '@slack/bolt';

describe('resolveBearer', () => {
  it('prefers the workspace token over the app default', () => {
    expect(resolveBearer({ token: 'sk-ws' }, 'sk-default')).toBe('sk-ws');
  });

  it('falls back to the app default when no workspace token', () => {
    expect(resolveBearer(undefined, 'sk-default')).toBe('sk-default');
    expect(resolveBearer({ token: '   ' }, 'sk-default')).toBe('sk-default');
  });

  it('returns empty (anonymous) when neither is set', () => {
    expect(resolveBearer(undefined, '')).toBe('');
  });
});

describe('installKey', () => {
  it('keys enterprise installs by enterprise id', () => {
    expect(installKey({ isEnterpriseInstall: true, enterpriseId: 'E1', teamId: 'T1' })).toBe('E:E1');
  });

  it('keys team installs by team id', () => {
    expect(installKey({ isEnterpriseInstall: false, teamId: 'T9' })).toBe('T:T9');
  });

  it('throws without any id', () => {
    expect(() => installKey({ isEnterpriseInstall: false })).toThrow(/missing/);
  });

  it('keys a completed installation record', () => {
    const inst = { team: { id: 'T5' }, enterprise: undefined } as unknown as Installation;
    expect(installKeyFromInstallation(inst)).toBe('T:T5');
  });
});

describe('HanzoFileInstallationStore', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'hanzo-slack-inst-'));
  });
  afterAll(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  });

  function newStore(): HanzoFileInstallationStore {
    return new HanzoFileInstallationStore(join(dir, `${randomUUID()}.json`));
  }

  it('round-trips an installation', async () => {
    const store = newStore();
    const inst = { team: { id: 'T1' } } as unknown as Installation;
    await store.storeInstallation(inst);
    const got = await store.fetchInstallation({ isEnterpriseInstall: false, teamId: 'T1' } as never);
    expect((got as { team?: { id?: string } }).team?.id).toBe('T1');
  });

  it('throws when an installation is missing', async () => {
    const store = newStore();
    await expect(
      store.fetchInstallation({ isEnterpriseInstall: false, teamId: 'nope' } as never),
    ).rejects.toThrow(/not found/);
  });

  it('binds and reads a per-workspace Hanzo token', async () => {
    const store = newStore();
    await store.setHanzoToken('T1', { token: 'sk-ws', owner: 'acme' });
    expect(await store.getHanzoToken('T1')).toEqual({ token: 'sk-ws', owner: 'acme' });
    expect(await store.getHanzoToken('T2')).toBeUndefined();
  });

  it('deletes an installation and its Hanzo token', async () => {
    const store = newStore();
    await store.storeInstallation({ team: { id: 'T1' } } as unknown as Installation);
    await store.setHanzoToken('T1', { token: 'sk-ws' });
    await store.deleteInstallation({ isEnterpriseInstall: false, teamId: 'T1' } as never);
    expect(await store.getHanzoToken('T1')).toBeUndefined();
  });

  it('serializes concurrent writes without losing updates', async () => {
    const store = newStore();
    await Promise.all([
      store.storeInstallation({ team: { id: 'T1' } } as unknown as Installation),
      store.setHanzoToken('T1', { token: 'sk-concurrent', owner: 'hanzo' }),
    ]);
    const got = await store.fetchInstallation({ isEnterpriseInstall: false, teamId: 'T1' } as never);
    expect((got as { team?: { id?: string } }).team?.id).toBe('T1');
    expect(await store.getHanzoToken('T1')).toEqual({ token: 'sk-concurrent', owner: 'hanzo' });
  });
});
