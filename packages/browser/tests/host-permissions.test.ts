import { describe, it, expect, vi } from 'vitest';
import {
  HANZO_ALL_ORIGINS,
  HANZO_CORE_ORIGINS,
  requestHanzoHostPermissions,
} from '../src/shared/host-permissions';

describe('requestHanzoHostPermissions', () => {
  it('invokes permissions.request synchronously to preserve Firefox MV3 user gesture', async () => {
    let calledSync = false;
    const request = vi.fn(() => {
      calledSync = true;
      return Promise.resolve(true);
    });

    const p = requestHanzoHostPermissions({ request });
    expect(calledSync).toBe(true);
    expect(request).toHaveBeenCalledWith({ origins: [...HANZO_ALL_ORIGINS] });
    await expect(p).resolves.toBe(true);
  });

  it('falls back to Hanzo core auth origins when <all_urls> is declined', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const granted = await requestHanzoHostPermissions({ request });
    expect(granted).toBe(true);
    expect(request).toHaveBeenNthCalledWith(1, { origins: [...HANZO_ALL_ORIGINS] });
    expect(request).toHaveBeenNthCalledWith(2, { origins: [...HANZO_CORE_ORIGINS] });
  });

  it('returns false cleanly when both requests are declined or throw', async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValueOnce(false);

    await expect(requestHanzoHostPermissions({ request })).resolves.toBe(false);
  });

  it('resolves true as a no-op when permissions API is unavailable', async () => {
    await expect(requestHanzoHostPermissions(null)).resolves.toBe(true);
    await expect(requestHanzoHostPermissions({})).resolves.toBe(true);
  });
});
