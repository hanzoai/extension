import { describe, it, expect, vi } from 'vitest';
import {
  parseTabId,
  tabTarget,
  unwrapEvaluateResult,
  listTabs,
  findActiveTab,
  createTabOrWindow,
} from '../src/shared/tab-id.js';

describe('parseTabId', () => {
  it('accepts a finite positive number', () => {
    expect(parseTabId(123)).toBe(123);
    expect(parseTabId(0)).toBe(0);
    expect(parseTabId(1888868904)).toBe(1888868904);
  });

  it('accepts negative numbers (some test fixtures use them)', () => {
    expect(parseTabId(-7)).toBe(-7);
  });

  it('rejects non-finite numbers (NaN / Infinity)', () => {
    expect(parseTabId(NaN)).toBeNull();
    expect(parseTabId(Infinity)).toBeNull();
    expect(parseTabId(-Infinity)).toBeNull();
  });

  it('parses "tab-NNN" format from Target.getTargets', () => {
    expect(parseTabId('tab-1888868904')).toBe(1888868904);
    expect(parseTabId('tab-0')).toBe(0);
    expect(parseTabId('tab-42')).toBe(42);
  });

  it('parses bare numeric strings', () => {
    expect(parseTabId('123')).toBe(123);
    expect(parseTabId('0')).toBe(0);
    expect(parseTabId('1888868904')).toBe(1888868904);
  });

  it('returns null for malformed strings', () => {
    expect(parseTabId('')).toBeNull();
    expect(parseTabId('abc')).toBeNull();
    expect(parseTabId('tab-')).toBeNull();
    expect(parseTabId('tab-abc')).toBeNull();
    expect(parseTabId('foo-123')).toBeNull();        // not "tab-" prefix
    expect(parseTabId('123abc')).toBeNull();
    expect(parseTabId('1.5e10abc')).toBeNull();
  });

  it('returns null for null / undefined / non-string non-number', () => {
    expect(parseTabId(null)).toBeNull();
    expect(parseTabId(undefined)).toBeNull();
    expect(parseTabId({})).toBeNull();
    expect(parseTabId([])).toBeNull();
    expect(parseTabId(true)).toBeNull();
  });

  it('does NOT match "tab-NN" embedded mid-string (security)', () => {
    // The regex anchors on (start | "tab-") and \d+$, so something like
    // "https://x.com/?tab-123" must NOT be parsed as tabId 123.
    expect(parseTabId('https://x.com/?tab-123')).toBeNull();
    // But pure "tab-123" still works.
    expect(parseTabId('tab-123')).toBe(123);
  });
});

describe('tabTarget', () => {
  it('returns empty object when nothing supplied', () => {
    expect(tabTarget(undefined)).toEqual({});
    expect(tabTarget({})).toEqual({});
  });

  it('forwards extra params unchanged', () => {
    expect(tabTarget({}, { url: 'https://example.com' }))
      .toEqual({ url: 'https://example.com' });
  });

  it('forwards tabId when present', () => {
    expect(tabTarget({ tabId: 42 })).toEqual({ tabId: 42 });
    expect(tabTarget({ tabId: 'tab-42' })).toEqual({ tabId: 'tab-42' });
  });

  it('forwards tabIndex when present', () => {
    expect(tabTarget({ tabIndex: 0 })).toEqual({ tabIndex: 0 });
    expect(tabTarget({ tabIndex: 3 })).toEqual({ tabIndex: 3 });
  });

  it('forwards both tabId and tabIndex', () => {
    expect(tabTarget({ tabId: 5, tabIndex: 2 }))
      .toEqual({ tabId: 5, tabIndex: 2 });
  });

  it('falls back to targetId when tabId absent', () => {
    expect(tabTarget({ targetId: 'tab-99' }))
      .toEqual({ tabId: 'tab-99' });
  });

  it('prefers tabId over targetId when both present', () => {
    expect(tabTarget({ tabId: 1, targetId: 'tab-2' }))
      .toEqual({ tabId: 1 });
  });

  it('does NOT forward null / undefined fields', () => {
    expect(tabTarget({ tabId: null, tabIndex: undefined } as any))
      .toEqual({});
  });

  it('extra params merged with tab fields, tab fields win on key collision', () => {
    const out = tabTarget({ tabId: 7 }, { tabId: 99, url: 'x' });
    // tabTarget assigns from `extra` first, then overlays the resolved
    // tab targeting — caller's tab id is authoritative.
    expect(out.tabId).toBe(7);
    expect(out.url).toBe('x');
  });
});

describe('unwrapEvaluateResult', () => {
  it('returns null/undefined unchanged', () => {
    expect(unwrapEvaluateResult(null)).toBeNull();
    expect(unwrapEvaluateResult(undefined)).toBeUndefined();
  });

  it('passes through bare primitives', () => {
    expect(unwrapEvaluateResult(42)).toBe(42);
    expect(unwrapEvaluateResult('hello')).toBe('hello');
    expect(unwrapEvaluateResult(true)).toBe(true);
    expect(unwrapEvaluateResult(false)).toBe(false);
    expect(unwrapEvaluateResult(0)).toBe(0);
  });

  it('unwraps the standard Chrome / CDP shape {result: {value: X}}', () => {
    expect(unwrapEvaluateResult({ result: { value: 2 } })).toBe(2);
    expect(unwrapEvaluateResult({ result: { value: 'ok' } })).toBe('ok');
    expect(unwrapEvaluateResult({ result: { value: null } })).toBeNull();
    expect(unwrapEvaluateResult({ result: { value: 0 } })).toBe(0);
  });

  it('unwraps full-CDP shape {result: {value, type}}', () => {
    expect(unwrapEvaluateResult({ result: { value: 'hi', type: 'string' } }))
      .toBe('hi');
  });

  it('unwraps legacy {result: bare} shape', () => {
    expect(unwrapEvaluateResult({ result: 7 })).toBe(7);
  });

  it('unwraps hanzo-tools {value: bare} shape', () => {
    expect(unwrapEvaluateResult({ value: 5 })).toBe(5);
  });

  it('returns undefined for empty {} (MV3 Promise drop)', () => {
    // The exact bug 1.8.3 fixes: executeScript serializes a Promise as {}
    // and the caller saw "result: {}" with no way to tell whether the
    // page returned an actual empty object or the bridge swallowed a
    // Promise. Empty plain-object → undefined sentinel.
    expect(unwrapEvaluateResult({})).toBeUndefined();
  });

  it('preserves a non-empty object that has none of the known keys', () => {
    const arbitrary = { foo: 1, bar: 2 };
    expect(unwrapEvaluateResult(arbitrary)).toEqual(arbitrary);
  });

  it('does NOT collapse arrays to undefined', () => {
    expect(unwrapEvaluateResult([])).toEqual([]);
    expect(unwrapEvaluateResult([1, 2, 3])).toEqual([1, 2, 3]);
  });

  it('handles deeply-nested shape: {result: {value: {result: {value: X}}}}', () => {
    // Only unwraps ONE layer — recursive unwrap would be wrong because
    // the page might legitimately have evaluated to {result: {value: X}}.
    expect(unwrapEvaluateResult({ result: { value: { result: { value: 9 } } } }))
      .toEqual({ result: { value: 9 } });
  });

  it('regression: 1+1 case (the bug from 1.8.1)', () => {
    // Sanity: the path that broke in 1.8.1 (returned {}) now returns 2.
    expect(unwrapEvaluateResult({ result: { value: 2 } })).toBe(2);
  });
});

describe('findActiveTab', () => {
  it('returns the active tab in the current window when present', async () => {
    const query = vi.fn(async (q: Record<string, unknown>) =>
      q.currentWindow ? [{ id: 10, url: 'https://hanzo.ai' }] : [],
    );
    const tab = await findActiveTab({ tabs: { query } });
    expect(tab).toEqual({ id: 10, url: 'https://hanzo.ai' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });

  it('falls back to lastFocusedWindow, any active tab, then any open tab', async () => {
    const query = vi.fn(async (q: Record<string, unknown>) => {
      if (q.currentWindow) return [];
      if (q.lastFocusedWindow) return [];
      if (q.active) return [];
      return [{ id: 42, url: 'https://example.com' }];
    });
    const tab = await findActiveTab({ tabs: { query } });
    expect(tab).toEqual({ id: 42, url: 'https://example.com' });
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('returns null when zero accessible tabs exist', async () => {
    const query = vi.fn(async () => []);
    const tab = await findActiveTab({ tabs: { query } });
    expect(tab).toBeNull();
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('continues past query errors to broader queries', async () => {
    const query = vi.fn(async (q: Record<string, unknown>) => {
      if (q.currentWindow) throw new Error('No current window');
      if (q.lastFocusedWindow) return [{ id: 7, url: 'https://a.test' }];
      return [];
    });
    const tab = await findActiveTab({ tabs: { query } });
    expect(tab).toEqual({ id: 7, url: 'https://a.test' });
  });
});

describe('createTabOrWindow', () => {
  it('uses tabs.create when a browser window is open', async () => {
    const createTab = vi.fn(async ({ url }: { url: string }) => ({ id: 11, url }));
    const createWin = vi.fn();
    const tab = await createTabOrWindow(
      { tabs: { create: createTab }, windows: { create: createWin } },
      'https://hanzo.ai',
    );
    expect(tab).toEqual({ id: 11, url: 'https://hanzo.ai' });
    expect(createTab).toHaveBeenCalledWith({ url: 'https://hanzo.ai' });
    expect(createWin).not.toHaveBeenCalled();
  });

  it('falls back to windows.create when tabs.create fails with no open window', async () => {
    const createTab = vi.fn(async () => {
      throw new Error('No current window');
    });
    const createWin = vi.fn(async ({ url }: { url: string }) => ({
      id: 99,
      tabs: [{ id: 101, url }],
    }));
    const tab = await createTabOrWindow(
      { tabs: { create: createTab }, windows: { create: createWin } },
      'https://hanzo.ai',
    );
    expect(tab).toEqual({ id: 101, url: 'https://hanzo.ai' });
    expect(createWin).toHaveBeenCalledWith({ url: 'https://hanzo.ai' });
  });

  it('queries tabs in the newly created window when windows.create omits tabs[]', async () => {
    const createTab = vi.fn(async () => {
      throw new Error('No current window');
    });
    const createWin = vi.fn(async () => ({ id: 55 }));
    const query = vi.fn(async () => [{ id: 202, url: 'about:blank' }]);
    const tab = await createTabOrWindow(
      { tabs: { create: createTab, query }, windows: { create: createWin } },
    );
    expect(tab).toEqual({ id: 202, url: 'about:blank' });
    expect(query).toHaveBeenCalledWith({ windowId: 55 });
  });

  it('rethrows the original tabs.create error when windows.create is unavailable', async () => {
    const createTab = vi.fn(async () => {
      throw new Error('No current window');
    });
    await expect(createTabOrWindow({ tabs: { create: createTab } })).rejects.toThrow(
      'No current window',
    );
  });

  it('omits url when blank or about:blank so Firefox never rejects with Illegal URL', async () => {
    const createTab = vi.fn(async () => {
      throw new Error('An unexpected error occurred');
    });
    const createWin = vi.fn(async (opts: { url?: string }) => ({
      id: 77,
      tabs: [{ id: 701, url: opts.url ?? 'about:blank' }],
    }));
    const tab = await createTabOrWindow(
      { tabs: { create: createTab }, windows: { create: createWin } },
      'about:blank',
    );
    expect(tab.id).toBe(701);
    expect(createTab).toHaveBeenCalledWith({});
    expect(createWin).toHaveBeenCalledWith({});
  });

  it('retries tabs.create against an existing normal window when Firefox topmost window fails', async () => {
    const createTab = vi.fn(async (opts: { url?: string; windowId?: number }) => {
      if (!opts.windowId) throw new Error('An unexpected error occurred');
      return { id: 303, url: opts.url, windowId: opts.windowId };
    });
    const getAll = vi.fn(async () => [
      { id: 1, type: 'popup' },
      { id: 2, type: 'normal' },
    ]);
    const createWin = vi.fn();
    const tab = await createTabOrWindow(
      { tabs: { create: createTab }, windows: { getAll, create: createWin } },
      'https://factory.hanzo.ai/',
    );
    expect(tab).toEqual({ id: 303, url: 'https://factory.hanzo.ai/', windowId: 2 });
    expect(createTab).toHaveBeenCalledWith({ url: 'https://factory.hanzo.ai/', windowId: 2 });
    expect(createWin).not.toHaveBeenCalled();
  });

  it('falls back to windows.create when Firefox returns "An unexpected error occurred" with 0 normal windows', async () => {
    const createTab = vi.fn(async () => {
      throw new Error('An unexpected error occurred');
    });
    const getAll = vi.fn(async () => []);
    const createWin = vi.fn(async ({ url }: { url?: string }) => ({
      id: 88,
      tabs: [{ id: 808, url }],
    }));
    const tab = await createTabOrWindow(
      { tabs: { create: createTab }, windows: { getAll, create: createWin } },
      'https://factory.hanzo.ai/',
    );
    expect(tab).toEqual({ id: 808, url: 'https://factory.hanzo.ai/' });
    expect(createWin).toHaveBeenCalledWith({ url: 'https://factory.hanzo.ai/' });
  });

  it('surfaces an actionable Private Window error when Firefox blocks both tabs.create and windows.create', async () => {
    const createTab = vi.fn(async () => {
      throw new Error('An unexpected error occurred');
    });
    const createWin = vi.fn(async () => {
      throw new Error('An unexpected error occurred');
    });
    await expect(
      createTabOrWindow(
        {
          tabs: { create: createTab },
          windows: { create: createWin, getAll: vi.fn(async () => []) },
          extension: { isAllowedIncognitoAccess: async () => false },
        },
        'https://factory.hanzo.ai/',
      ),
    ).rejects.toThrow(/Run in Private Windows/);
  });
});

describe('listTabs and windows.getAll fallback', () => {
  it('returns about: tabs directly when tabs.query({}) reports them', async () => {
    const aboutTabs = [
      { id: 1, title: 'Settings', url: 'about:preferences', active: false },
      { id: 2, title: 'Add-ons Manager', url: 'about:addons', active: true },
    ];
    const query = vi.fn(async () => aboutTabs);
    const tabs = await listTabs({ tabs: { query } });
    expect(tabs).toEqual(aboutTabs);
  });

  it('falls back to windows.getAll({ populate: true }) when tabs.query({}) returns empty', async () => {
    const query = vi.fn(async () => []);
    const getAll = vi.fn(async () => [
      {
        id: 10,
        type: 'normal',
        tabs: [
          { id: 11, title: 'Settings', url: 'about:preferences', active: false },
          { id: 12, title: 'Add-ons Manager', url: 'about:addons', active: true },
        ],
      },
    ]);
    const tabs = await listTabs({ tabs: { query }, windows: { getAll } });
    expect(tabs).toHaveLength(2);
    expect(tabs[1].url).toBe('about:addons');

    const active = await findActiveTab({ tabs: { query }, windows: { getAll } });
    expect(active?.id).toBe(12);
    expect(active?.url).toBe('about:addons');
  });

  it('returns empty array when zero windows/tabs exist', async () => {
    const tabs = await listTabs({
      tabs: { query: vi.fn(async () => []) },
      windows: { getAll: vi.fn(async () => []) },
    });
    expect(tabs).toEqual([]);
  });
});
