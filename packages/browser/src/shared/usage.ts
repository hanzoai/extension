// Browser-context usage bridge — maps claude.ai and chatgpt.com web sessions
// onto @hanzo/usage's public UsageSnapshot / RateWindow types, and optionally
// syncs snapshots to POST https://api.hanzo.ai/v1/usage when signed into Hanzo.
//
// Uses type-only imports from @hanzo/usage so the MV3 background bundle stays
// lean (importing the runtime barrel pulls ~28 KB of unused Node/API-key
// providers via non-pure providerRegistry init).

import type { UsageSnapshot, RateWindow, NamedRateWindow } from '@hanzo/usage';
import {
  getChatGptSession,
  getChatGptSubscription,
  parseChatGptWhamUsage,
  type ChatGptCreditsInfo,
  type ChatGptSubscriptionInfo,
  type ChatGptUsageInfo,
} from './chatgpt-web.js';
import { API_BASE_URL } from './config.js';

export interface ProviderUsageMeta {
  authenticated?: boolean;
  limitReached?: boolean;
  modelUsage?: ChatGptUsageInfo['modelUsage'];
  credits?: ChatGptCreditsInfo;
  subscription?: ChatGptSubscriptionInfo;
}

/** Serialisable per-provider result sent to the popup and ZAP callers. */
export interface ProviderUsage {
  providerId: string;
  displayName: string;
  color?: string;
  dashboardUrl?: string;
  snapshot?: UsageSnapshot;
  meta?: ProviderUsageMeta;
  /** User-facing failure reason (e.g. "Open chatgpt.com to sign in"). */
  error?: string;
}

const CLAUDE_BASE: ProviderUsage = {
  providerId: 'claude',
  displayName: 'Claude',
  color: '#d97757',
  dashboardUrl: 'https://claude.ai/settings/usage',
};

const CODEX_BASE: ProviderUsage = {
  providerId: 'codex',
  displayName: 'Codex',
  color: '#10a37f',
  dashboardUrl: 'https://chatgpt.com/codex/settings/usage',
};

const CHATGPT_WEB_BASE: ProviderUsage = {
  providerId: 'chatgpt',
  displayName: 'ChatGPT Web',
  color: '#10a37f',
  dashboardUrl: 'https://chatgpt.com/#settings/Account',
};

const fetchJson = async (
  url: string,
  headers: Record<string, string> = { Accept: 'application/json' },
  timeoutMs = 30_000,
): Promise<{ status: number; text: string }> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      credentials: 'include',
      signal: controller.signal,
    });
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timeout);
  }
};

const isAuthStatus = (status: number): boolean => status === 401 || status === 403;

// ── Claude (claude.ai web session) ───────────────────────────────────────────

interface ClaudeWindow {
  utilization?: number;
  used_percent?: number;
  resets_at?: string;
}
interface ClaudeUsageResponse {
  five_hour?: ClaudeWindow;
  seven_day?: ClaudeWindow;
  seven_day_sonnet?: ClaudeWindow;
  seven_day_opus?: ClaudeWindow;
  subscriptionType?: string;
  rate_limit_tier?: string;
  extra_usage?: { used_cents?: number; limit_cents?: number };
}

const toClaudeWindow = (w: ClaudeWindow | undefined, windowMinutes: number): RateWindow | undefined => {
  const used = w?.utilization ?? w?.used_percent;
  if (typeof used !== 'number') return undefined;
  return { usedPercent: used, windowMinutes, resetsAt: w?.resets_at };
};

export const fetchClaude = async (): Promise<ProviderUsage> => {
  try {
    const orgRes = await fetchJson('https://claude.ai/api/organizations');
    if (orgRes.status !== 200) {
      return {
        ...CLAUDE_BASE,
        error: isAuthStatus(orgRes.status) ? 'Open claude.ai to sign in' : `HTTP ${orgRes.status}`,
      };
    }
    const orgs = JSON.parse(orgRes.text) as Array<{ uuid?: string; name?: string }>;
    const org = Array.isArray(orgs) ? orgs[0] : undefined;
    if (!org?.uuid) return { ...CLAUDE_BASE, error: 'Open claude.ai to sign in' };

    const usageRes = await fetchJson(`https://claude.ai/api/organizations/${org.uuid}/usage`);
    if (usageRes.status !== 200) {
      return {
        ...CLAUDE_BASE,
        error: isAuthStatus(usageRes.status) ? 'Open claude.ai to sign in' : `HTTP ${usageRes.status}`,
      };
    }
    const body = JSON.parse(usageRes.text) as ClaudeUsageResponse;
    const now = new Date().toISOString();
    const extras: NamedRateWindow[] = [];
    for (const [key, title] of [
      ['seven_day_sonnet', 'Sonnet weekly'],
      ['seven_day_opus', 'Opus weekly'],
    ] as const) {
      const window = toClaudeWindow(body[key], 10_080);
      if (window) extras.push({ id: key, title, window, usageKnown: true });
    }
    const snapshot: UsageSnapshot = {
      providerId: 'claude',
      primary: toClaudeWindow(body.five_hour, 300),
      secondary: toClaudeWindow(body.seven_day, 10_080),
      extraRateWindows: extras.length ? extras : undefined,
      identity: {
        providerId: 'claude',
        accountOrganization: org.name || undefined,
        plan: body.subscriptionType ?? body.rate_limit_tier,
        loginMethod: 'web',
      },
      providerCost:
        body.extra_usage && typeof body.extra_usage.used_cents === 'number'
          ? {
              used: body.extra_usage.used_cents / 100,
              limit:
                typeof body.extra_usage.limit_cents === 'number'
                  ? body.extra_usage.limit_cents / 100
                  : undefined,
              currencyCode: 'USD',
              period: 'monthly',
              updatedAt: now,
            }
          : undefined,
      dataConfidence: 'percentOnly',
      updatedAt: now,
    };
    return { ...CLAUDE_BASE, snapshot };
  } catch (e) {
    return { ...CLAUDE_BASE, error: e instanceof Error ? e.message : String(e) };
  }
};

// ── Codex / ChatGPT (chatgpt.com web session) ────────────────────────────────

const buildCodexExtras = (parsed: ChatGptUsageInfo): NamedRateWindow[] | undefined => {
  const extras: NamedRateWindow[] = [];
  if (parsed.codeReviewWindow) {
    extras.push({ id: 'code_review', title: 'Code review', window: parsed.codeReviewWindow, usageKnown: true });
  }
  for (const item of parsed.additionalLimits ?? []) {
    if (item.primaryWindow) {
      extras.push({ id: item.id, title: item.title, window: item.primaryWindow, usageKnown: true });
    }
    if (item.secondaryWindow) {
      extras.push({
        id: `${item.id}_secondary`,
        title: `${item.title} weekly`,
        window: item.secondaryWindow,
        usageKnown: true,
      });
    }
  }
  return extras.length ? extras : undefined;
};

/** Fetch BOTH Codex CLI/Cloud rate limits and ChatGPT Web plan/quota in one session pass. */
export const fetchChatGptPair = async (): Promise<[ProviderUsage, ProviderUsage]> => {
  try {
    const session = await getChatGptSession().catch(() => null);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (session?.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
    const [res, subscription] = await Promise.all([
      fetchJson('https://chatgpt.com/backend-api/wham/usage', headers),
      session?.authenticated ? getChatGptSubscription(headers) : Promise.resolve(undefined),
    ]);
    const now = new Date().toISOString();
    if (res.status !== 200) {
      const errMsg = isAuthStatus(res.status) ? 'Open chatgpt.com to sign in' : `HTTP ${res.status}`;
      const codexErr: ProviderUsage = { ...CODEX_BASE, error: errMsg };
      if (session?.authenticated) {
        const webOnly: ProviderUsage = {
          ...CHATGPT_WEB_BASE,
          snapshot: {
            providerId: 'chatgpt',
            identity: {
              providerId: 'chatgpt',
              plan: session.planType || subscription?.plan || undefined,
              accountEmail: session.user?.email || undefined,
              accountOrganization: subscription?.billingPeriod || undefined,
              loginMethod: 'web',
            },
            subscriptionExpiresAt: subscription?.expiresAt,
            subscriptionRenewsAt: subscription?.renewsAt,
            dataConfidence: 'unknown',
            updatedAt: now,
          },
          meta: { authenticated: true, subscription },
        };
        return [codexErr, webOnly];
      }
      return [codexErr, { ...CHATGPT_WEB_BASE, error: errMsg }];
    }

    const body = JSON.parse(res.text) as Record<string, any>;
    const parsed = parseChatGptWhamUsage(body, subscription);
    const plan = body.plan_type || session?.planType || subscription?.plan || undefined;
    const email = session?.user?.email || undefined;
    const extraRateWindows = buildCodexExtras(parsed);

    const codex: ProviderUsage = {
      ...CODEX_BASE,
      snapshot: {
        providerId: 'codex',
        primary: parsed.primaryWindow,
        secondary: parsed.secondaryWindow,
        ...(extraRateWindows ? { extraRateWindows } : {}),
        identity: {
          providerId: 'codex',
          plan,
          accountEmail: email,
          loginMethod: 'web',
        },
        dataConfidence: 'percentOnly',
        updatedAt: now,
      },
      meta: {
        authenticated: session?.authenticated ?? true,
        limitReached: parsed.limitReached,
        credits: parsed.credits,
      },
    };

    const chatgpt: ProviderUsage = {
      ...CHATGPT_WEB_BASE,
      snapshot: {
        providerId: 'chatgpt',
        primary: parsed.primaryWindow,
        secondary: parsed.secondaryWindow,
        identity: {
          providerId: 'chatgpt',
          plan,
          accountEmail: email,
          accountOrganization: subscription?.billingPeriod || undefined,
          loginMethod: 'web',
        },
        ...(subscription?.expiresAt ? { subscriptionExpiresAt: subscription.expiresAt } : {}),
        ...(subscription?.renewsAt ? { subscriptionRenewsAt: subscription.renewsAt } : {}),
        dataConfidence: parsed.primaryWindow || parsed.secondaryWindow ? 'percentOnly' : 'unknown',
        updatedAt: now,
      },
      meta: {
        authenticated: session?.authenticated ?? true,
        limitReached: parsed.limitReached,
        modelUsage: parsed.modelUsage,
        credits: parsed.credits,
        subscription,
      },
    };

    return [codex, chatgpt];
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return [{ ...CODEX_BASE, error: msg }, { ...CHATGPT_WEB_BASE, error: msg }];
  }
};

export const fetchCodex = async (): Promise<ProviderUsage> => (await fetchChatGptPair())[0];

export const fetchChatGptWeb = async (): Promise<ProviderUsage> => (await fetchChatGptPair())[1];

/** Fetch Claude + Codex + ChatGPT Web usage in parallel from the current browser session. */
export const fetchAllUsage = async (): Promise<ProviderUsage[]> => {
  const [claude, [codex, chatgpt]] = await Promise.all([fetchClaude(), fetchChatGptPair()]);
  return [claude, codex, chatgpt];
};

// ── Opt-in Hanzo Cloud usage ingest (POST https://api.hanzo.ai/v1/usage) ─────

export type UsageWindowClass = '6h' | 'day' | 'week' | 'month';

/** Wire sample matching cloud/apps/usage/account.go `sampleReq` (no client `ts`). */
export interface UsageSample {
  provider: string;
  account?: string;
  plan?: string;
  kind?: 'subscription' | 'apikey';
  machine: string;
  lane?: string;
  window: UsageWindowClass;
  windowMinutes?: number;
  resetsAt?: string;
  usedPct: number;
  confidence: string;
  synthetic?: boolean;
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  costCents?: number;
  costLimitCents?: number;
  currency?: string;
}

export interface UsageSyncOptions {
  providers?: ProviderUsage[];
  token?: string | null;
  getToken?: () => Promise<string | null | undefined>;
  apiBaseUrl?: string;
  machine?: string;
}

export interface UsageSyncResult {
  synced: boolean;
  skipped?: boolean;
  reason?: string;
  accepted: number;
  stored: boolean;
  samples: number;
}

const windowClass = (minutes: number | undefined, fallback: UsageWindowClass): UsageWindowClass => {
  if (!minutes || minutes <= 0) return fallback;
  if (minutes <= 360) return '6h';
  if (minutes <= 1440) return 'day';
  if (minutes <= 10_080) return 'week';
  return 'month';
};

const rfc3339 = (iso?: string): string | undefined => {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

/** Map ProviderUsage snapshots into canonical `/v1/usage` batch samples. */
export function buildUsageSamples(
  providers: ProviderUsage[],
  machine = 'browser-extension',
): UsageSample[] {
  const samples: UsageSample[] = [];
  for (const p of providers) {
    const s = p.snapshot;
    if (!s) continue;
    const provider = (s.providerId || p.providerId).trim();
    if (!provider) continue;
    const account = s.identity?.accountEmail?.trim() || s.identity?.accountOrganization?.trim() || undefined;
    const plan = s.identity?.plan?.trim() || undefined;
    const kind: 'subscription' | 'apikey' = /api|key|token/i.test(s.identity?.loginMethod || '')
      ? 'apikey'
      : 'subscription';
    const lanes: Array<[string, RateWindow, UsageWindowClass]> = [];
    if (s.primary) lanes.push([s.primary.windowMinutes === 300 ? 'five_hour' : 'primary', s.primary, '6h']);
    if (s.secondary) lanes.push([s.secondary.windowMinutes === 10_080 ? 'seven_day' : 'secondary', s.secondary, 'week']);
    if (s.tertiary) lanes.push(['tertiary', s.tertiary, 'month']);
    for (const extra of s.extraRateWindows ?? []) {
      if (extra?.window && typeof extra.window.usedPercent === 'number') {
        lanes.push([extra.id || extra.title || 'extra', extra.window, 'week']);
      }
    }
    lanes.forEach(([lane, w, fallback], idx) => {
      const sample: UsageSample = {
        provider,
        machine,
        lane,
        window: windowClass(w.windowMinutes, fallback),
        usedPct: Math.max(0, Math.min(100, w.usedPercent)),
        confidence: s.dataConfidence || 'unknown',
        kind,
      };
      if (account) sample.account = account;
      if (plan) sample.plan = plan;
      if (w.windowMinutes && w.windowMinutes > 0) sample.windowMinutes = Math.round(w.windowMinutes);
      const resets = rfc3339(w.resetsAt);
      if (resets) sample.resetsAt = resets;
      if (w.isSyntheticPlaceholder) sample.synthetic = true;
      if (idx === 0 && s.totals) {
        if (s.totals.requests) sample.requests = s.totals.requests;
        if (s.totals.inputTokens) sample.inputTokens = s.totals.inputTokens;
        if (s.totals.outputTokens) sample.outputTokens = s.totals.outputTokens;
        if (s.totals.tokens) sample.totalTokens = s.totals.tokens;
        if (s.totals.cachedInputTokens) sample.cachedInputTokens = s.totals.cachedInputTokens;
      }
      if (idx === 0 && s.providerCost) {
        sample.costCents = Math.round(s.providerCost.used * 100);
        if (typeof s.providerCost.limit === 'number') {
          sample.costLimitCents = Math.round(s.providerCost.limit * 100);
        }
        if (s.providerCost.currencyCode) sample.currency = s.providerCost.currencyCode;
      }
      samples.push(sample);
    });
  }
  return samples;
}

/** Opt-in sync of fetched provider usage snapshots to POST /v1/usage.
 *  Cleanly no-ops when unauthenticated, empty, or offline. */
export async function syncUsageToHanzo(opts: UsageSyncOptions = {}): Promise<UsageSyncResult> {
  const token = (opts.token ?? (await opts.getToken?.().catch(() => null)) ?? '').trim();
  if (!token) {
    return { synced: false, skipped: true, reason: 'unauthenticated', accepted: 0, stored: false, samples: 0 };
  }
  const providers = opts.providers ?? (await fetchAllUsage());
  const samples = buildUsageSamples(providers, opts.machine || 'browser-extension');
  if (!samples.length) {
    return { synced: false, skipped: true, reason: 'no-samples', accepted: 0, stored: false, samples: 0 };
  }
  const base = (opts.apiBaseUrl || API_BASE_URL).replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${base}/v1/usage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ samples }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { synced: false, skipped: true, reason: `HTTP ${res.status}`, accepted: 0, stored: false, samples: samples.length };
    }
    const data = (await res.json().catch(() => ({}))) as { accepted?: number; stored?: boolean };
    return {
      synced: true,
      accepted: typeof data.accepted === 'number' ? data.accepted : samples.length,
      stored: Boolean(data.stored),
      samples: samples.length,
    };
  } catch (e) {
    return {
      synced: false,
      skipped: true,
      reason: e instanceof Error ? e.message : 'offline',
      accepted: 0,
      stored: false,
      samples: samples.length,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** Shared throttled usage refresher for Chrome/Firefox background workers. */
export function createUsageRefresher(deps: {
  storage: { get(keys: string[]): Promise<Record<string, any>>; set(items: Record<string, any>): Promise<void> };
  remember: (storage: any, usage: ProviderUsage[]) => Promise<void>;
  getToken: () => Promise<string | null | undefined>;
  intervalMs?: number;
}) {
  let lastAt = 0;
  let inFlight: Promise<ProviderUsage[]> | null = null;
  const interval = deps.intervalMs ?? 5 * 60_000;
  return async (force = false): Promise<ProviderUsage[] | null> => {
    if (!force && lastAt > 0 && Date.now() - lastAt < interval) return null;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const providers = await fetchAllUsage();
        lastAt = Date.now();
        await deps.remember(deps.storage, providers).catch(() => {});
        await syncUsageToHanzo({ providers, getToken: deps.getToken }).catch(() => {});
        return providers;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}
