/**
 * Tab ID resolution shared between Chrome (browser-dispatch.ts) and Firefox
 * (background-firefox.ts) so both dispatch paths accept the same set of input
 * formats:
 *
 *   - number                   → returned as-is.
 *   - "tab-NNN"                → the targetId string returned by
 *                                Target.getTargets / the tabs MCP action.
 *   - "NNN"                    → bare numeric string.
 *   - undefined / null / other → null (caller falls back to active tab).
 *
 * Without this normalisation the bridges silently rejected anything that
 * wasn't already a number, which made multi-window automation impossible
 * because Target.getTargets returns string ids.
 */
export function parseTabId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  if (raw === '') return null;                          // Number('') === 0, reject explicitly.
  // The whole string must be either "tab-NNN" or "NNN" — fully anchored
  // so a URL like "https://x.com/?tab-123" cannot be coerced into a tab id.
  const m = raw.match(/^(?:tab-)?(\d+)$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Build the target portion of a sendRaw payload. Always returns an object
 * (so it composes cleanly with `tabTarget({...other_params})`). Empty when
 * the caller didn't specify any tab targeting — caller's downstream
 * handler then falls back to the active tab.
 *
 * Accepts both `tabId` (number / "tab-N" / "N") and `targetId` (string)
 * and `tabIndex` (number into current window). `tabId` wins over
 * `targetId`, `tabIndex` wins only when the others aren't present.
 */
export function tabTarget(
  source: Record<string, unknown> | undefined,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(extra || {}) };
  if (!source) return out;
  if (source.tabId !== undefined && source.tabId !== null) {
    out.tabId = source.tabId;
  } else if (source.targetId !== undefined && source.targetId !== null) {
    out.tabId = source.targetId;
  }
  if (source.tabIndex !== undefined && source.tabIndex !== null) {
    out.tabIndex = source.tabIndex;
  }
  return out;
}

export interface TabLike {
  id?: number;
  windowId?: number;
  url?: string;
  title?: string;
  active?: boolean;
  status?: string;
  favIconUrl?: string;
}

/**
 * Find an accessible active tab even when the focused window is not a normal
 * browser window (e.g. detached DevTools, extension popup, or another macOS
 * Space). Returns `null` only when zero accessible tabs exist (for example on
 * macOS when all browser windows were closed while the app stays in the Dock,
 * or when all open windows are Private Browsing windows without permission).
 */
export async function findActiveTab<T extends TabLike = TabLike>(api: {
  tabs: { query: (q: Record<string, unknown>) => Promise<T[]> | T[] };
}): Promise<T | null> {
  const queries: Array<Record<string, unknown>> = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true },
    {},
  ];
  for (const q of queries) {
    try {
      const tabs = await api.tabs.query(q);
      const found = tabs?.find((t) => typeof t?.id === 'number' && Number.isFinite(t.id));
      if (found) return found;
    } catch {
      // Try the next broader query.
    }
  }
  return null;
}

/**
 * Open a tab at `url`, falling back to `windows.create({ url })` when the
 * browser has zero open windows (common on macOS after closing the last window
 * while the browser process remains connected to ZAP).
 */
export async function createTabOrWindow<T extends TabLike = TabLike>(
  api: {
    tabs: {
      create: (opts: { url: string }) => Promise<T> | T;
      query?: (q: Record<string, unknown>) => Promise<T[]> | T[];
    };
    windows?: {
      create: (opts: { url: string }) => Promise<{ id?: number; tabs?: T[] } | undefined>;
    };
  },
  url = 'about:blank',
): Promise<T> {
  let tabErr: unknown;
  try {
    const tab = await api.tabs.create({ url });
    if (tab && typeof tab.id === 'number' && Number.isFinite(tab.id)) return tab;
  } catch (err) {
    tabErr = err;
  }
  if (api.windows?.create) {
    const win = await api.windows.create({ url });
    const first = win?.tabs?.find((t) => typeof t?.id === 'number' && Number.isFinite(t.id));
    if (first) return first;
    if (win?.id !== undefined && api.tabs.query) {
      const tabs = await api.tabs.query({ windowId: win.id });
      const found = tabs?.find((t) => typeof t?.id === 'number' && Number.isFinite(t.id));
      if (found) return found;
    }
  }
  if (tabErr instanceof Error) throw tabErr;
  throw new Error('Failed to create tab');
}

/**
 * Unwrap a CDP / extension `Runtime.evaluate` response to the bare value.
 * Handles every shape the Chrome and Firefox extensions can hand back:
 *
 *   - {result: {value: X}}                    → X       (Chrome / CDP)
 *   - {result: {value: X, type: 'number'}}    → X       (full CDP)
 *   - {result: X}                             → X       (legacy)
 *   - {value: X}                              → X       (Hanzo MCP tools)
 *   - {} (empty object from undefined Promise serialization in MV3)
 *                                              → undefined
 *   - bare value                              → value as-is
 *
 * Why: `executeScript` in Firefox MV3 returns `[undefined]` for async
 * results, which JSON-encodes to `{}`. Without explicit handling the
 * caller saw `result: {}` and couldn't tell the difference between
 * "evaluation produced an empty object" and "the bridge swallowed the
 * actual value". Now we return undefined for the empty-Promise case
 * and surface the real value for everything else.
 */
export function unwrapEvaluateResult(raw: unknown): unknown {
  if (raw === null || raw === undefined) return raw;
  if (typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  // Most-specific shape first: {result: {value: ...}}
  const inner = obj.result;
  if (inner && typeof inner === 'object' && 'value' in (inner as object)) {
    return (inner as Record<string, unknown>).value;
  }
  // {result: bare}
  if ('result' in obj) return obj.result;
  // {value: bare} - hanzo-tools shape
  if ('value' in obj) return obj.value;
  // Empty {} -> undefined (MV3 Promise drop)
  if (Object.keys(obj).length === 0 && !Array.isArray(obj)) return undefined;
  return raw;
}
