import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fetchCodex,
  fetchClaude,
  buildUsageSamples,
  syncUsageToHanzo,
  type ProviderUsage,
} from '../src/shared/usage';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('shared/usage — ChatGPT/Codex & Claude web usage + /v1/usage sync', () => {
  const prevFetch = globalThis.fetch;
  const prevChrome = (globalThis as any).chrome;

  beforeEach(() => {
    (globalThis as any).chrome = undefined;
  });

  afterEach(() => {
    globalThis.fetch = prevFetch;
    (globalThis as any).chrome = prevChrome;
    vi.restoreAllMocks();
  });

  it('fetchCodex() attaches Authorization: Bearer when getChatGptSession() returns a token and preserves identity metadata', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === 'https://chatgpt.com/api/auth/session') {
        return jsonResponse({
          accessToken: 'cgpt-tok-123',
          planType: 'plus',
          user: { id: 'u1', name: 'Alice', email: 'alice@hanzo.ai' },
        });
      }
      if (url === 'https://chatgpt.com/backend-api/wham/usage') {
        return jsonResponse({
          rate_limit: {
            primary_window: {
              used_percent: 37,
              limit_window_seconds: 18_000,
              reset_at: 1_800_000_000,
            },
            secondary_window: {
              used_percent: 12,
              limit_window_seconds: 604_800,
              reset_at: 1_800_500_000,
            },
          },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const result = await fetchCodex();

    expect(result.error).toBeUndefined();
    expect(result.providerId).toBe('codex');
    expect(result.snapshot?.primary).toEqual({
      usedPercent: 37,
      windowMinutes: 300,
      resetsAt: new Date(1_800_000_000 * 1000).toISOString(),
    });
    expect(result.snapshot?.secondary).toEqual({
      usedPercent: 12,
      windowMinutes: 10_080,
      resetsAt: new Date(1_800_500_000 * 1000).toISOString(),
    });
    // Preserves planType fallback & user.email from getChatGptSession()
    expect(result.snapshot?.identity).toEqual({
      providerId: 'codex',
      plan: 'plus',
      accountEmail: 'alice@hanzo.ai',
      loginMethod: 'web',
    });

    const usageCall = calls.find((c) => c.url === 'https://chatgpt.com/backend-api/wham/usage');
    expect(usageCall).toBeDefined();
    expect(usageCall?.init?.credentials).toBe('include');
    expect((usageCall?.init?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer cgpt-tok-123',
    );
  });

  it('fetchCodex() prefers body.plan_type when returned by wham/usage while keeping session email', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://chatgpt.com/api/auth/session') {
        return jsonResponse({
          accessToken: 'cgpt-pro-tok',
          user: { email: 'pro@hanzo.ai' },
        });
      }
      return jsonResponse({
        plan_type: 'pro',
        rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18_000 } },
      });
    }) as typeof fetch;

    const result = await fetchCodex();
    expect(result.snapshot?.identity?.plan).toBe('pro');
    expect(result.snapshot?.identity?.accountEmail).toBe('pro@hanzo.ai');
  });

  it('fetchCodex() falls back to cookie-only when session has no token and returns "Open chatgpt.com to sign in" on 401', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === 'https://chatgpt.com/api/auth/session') {
        return jsonResponse({}, 401);
      }
      if (url === 'https://chatgpt.com/backend-api/wham/usage') {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const result = await fetchCodex();

    expect(result.snapshot).toBeUndefined();
    expect(result.error).toBe('Open chatgpt.com to sign in');

    const usageCall = calls.find((c) => c.url === 'https://chatgpt.com/backend-api/wham/usage');
    expect(usageCall).toBeDefined();
    expect(usageCall?.init?.credentials).toBe('include');
    expect((usageCall?.init?.headers as Record<string, string>)?.Authorization).toBeUndefined();
  });

  it('fetchClaude() parses claude.ai web session windows and extra lanes', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://claude.ai/api/organizations') {
        return jsonResponse([{ uuid: 'org-123', name: 'Hanzo Lab' }]);
      }
      if (url === 'https://claude.ai/api/organizations/org-123/usage') {
        return jsonResponse({
          five_hour: { utilization: 47, resets_at: '2026-12-04T00:00:00.000Z' },
          seven_day: { utilization: 12, resets_at: '2026-12-10T00:00:00.000Z' },
          seven_day_sonnet: { utilization: 30, resets_at: '2026-12-10T00:00:00.000Z' },
          subscriptionType: 'max',
          extra_usage: { used_cents: 1250, limit_cents: 5000 },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const result = await fetchClaude();
    expect(result.error).toBeUndefined();
    expect(result.snapshot?.primary?.usedPercent).toBe(47);
    expect(result.snapshot?.secondary?.usedPercent).toBe(12);
    expect(result.snapshot?.extraRateWindows).toHaveLength(1);
    expect(result.snapshot?.identity?.accountOrganization).toBe('Hanzo Lab');
    expect(result.snapshot?.providerCost?.used).toBe(12.5);
  });

  it('syncUsageToHanzo() posts exact /v1/usage batch payload matching cloud/apps/usage/account.go', async () => {
    const providers: ProviderUsage[] = [
      {
        providerId: 'codex',
        displayName: 'Codex',
        snapshot: {
          providerId: 'codex',
          primary: {
            usedPercent: 37,
            windowMinutes: 300,
            resetsAt: '2026-12-04T02:00:00.000Z',
          },
          secondary: {
            usedPercent: 12,
            windowMinutes: 10_080,
            resetsAt: '2026-12-10T02:00:00.000Z',
          },
          identity: {
            providerId: 'codex',
            accountEmail: 'alice@hanzo.ai',
            plan: 'plus',
            loginMethod: 'web',
          },
          dataConfidence: 'percentOnly',
          updatedAt: '2026-12-03T22:00:00.000Z',
        },
      },
      {
        providerId: 'claude',
        displayName: 'Claude',
        snapshot: {
          providerId: 'claude',
          primary: {
            usedPercent: 47,
            windowMinutes: 300,
            resetsAt: '2026-12-04T00:00:00.000Z',
          },
          extraRateWindows: [
            {
              id: 'seven_day_opus',
              title: 'Opus weekly',
              window: { usedPercent: 80, windowMinutes: 10_080 },
              usageKnown: true,
            },
          ],
          identity: {
            providerId: 'claude',
            accountOrganization: 'Hanzo Lab',
            plan: 'max',
            loginMethod: 'web',
          },
          providerCost: {
            used: 12.5,
            limit: 50,
            currencyCode: 'USD',
            updatedAt: '2026-12-03T22:00:00.000Z',
          },
          dataConfidence: 'percentOnly',
          updatedAt: '2026-12-03T22:00:00.000Z',
        },
      },
    ];

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({ accepted: 4, stored: true }, 202);
    }) as typeof fetch;

    const res = await syncUsageToHanzo({
      providers,
      token: 'iam-jwt-xyz',
      machine: 'chrome-ext-1',
    });

    expect(res).toEqual({
      synced: true,
      accepted: 4,
      stored: true,
      samples: 4,
    });
    expect(capturedUrl).toBe('https://api.hanzo.ai/v1/usage');
    expect(capturedInit?.method).toBe('POST');
    expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe(
      'Bearer iam-jwt-xyz',
    );
    expect((capturedInit?.headers as Record<string, string>)?.['Content-Type']).toBe(
      'application/json',
    );

    const payload = JSON.parse(String(capturedInit?.body));
    expect(payload.samples).toHaveLength(4);
    // Server owns observation clock — client must never send `ts`
    for (const s of payload.samples) {
      expect(s.ts).toBeUndefined();
      expect(['6h', 'day', 'week', 'month']).toContain(s.window);
      expect(s.machine).toBe('chrome-ext-1');
    }
    expect(payload.samples[0]).toEqual({
      provider: 'codex',
      account: 'alice@hanzo.ai',
      plan: 'plus',
      kind: 'subscription',
      machine: 'chrome-ext-1',
      lane: 'five_hour',
      window: '6h',
      windowMinutes: 300,
      resetsAt: '2026-12-04T02:00:00.000Z',
      usedPct: 37,
      confidence: 'percentOnly',
    });
    expect(payload.samples[1]).toEqual({
      provider: 'codex',
      account: 'alice@hanzo.ai',
      plan: 'plus',
      kind: 'subscription',
      machine: 'chrome-ext-1',
      lane: 'seven_day',
      window: 'week',
      windowMinutes: 10_080,
      resetsAt: '2026-12-10T02:00:00.000Z',
      usedPct: 12,
      confidence: 'percentOnly',
    });
    // Claude primary carries providerCost; extra lane does not duplicate cost
    expect(payload.samples[2].costCents).toBe(1250);
    expect(payload.samples[2].costLimitCents).toBe(5000);
    expect(payload.samples[2].currency).toBe('USD');
    expect(payload.samples[3].lane).toBe('seven_day_opus');
    expect(payload.samples[3].costCents).toBeUndefined();
  });

  it('syncUsageToHanzo() skips cleanly when unauthenticated without calling fetch', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;

    const res = await syncUsageToHanzo({
      getToken: async () => null,
      providers: [
        {
          providerId: 'codex',
          displayName: 'Codex',
          snapshot: {
            providerId: 'codex',
            primary: { usedPercent: 10, windowMinutes: 300 },
            dataConfidence: 'percentOnly',
            updatedAt: '2026-12-03T22:00:00.000Z',
          },
        },
      ],
    });

    expect(res).toEqual({
      synced: false,
      skipped: true,
      reason: 'unauthenticated',
      accepted: 0,
      stored: false,
      samples: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('syncUsageToHanzo() skips cleanly when offline (sovereign mode never throws)', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('network down');
    }) as typeof fetch;

    const samples = buildUsageSamples([
      {
        providerId: 'codex',
        displayName: 'Codex',
        snapshot: {
          providerId: 'codex',
          primary: { usedPercent: 25, windowMinutes: 300 },
          dataConfidence: 'percentOnly',
          updatedAt: '2026-12-03T22:00:00.000Z',
        },
      },
    ]);
    expect(samples).toHaveLength(1);

    const res = await syncUsageToHanzo({
      token: 'iam-jwt-xyz',
      providers: [
        {
          providerId: 'codex',
          displayName: 'Codex',
          snapshot: {
            providerId: 'codex',
            primary: { usedPercent: 25, windowMinutes: 300 },
            dataConfidence: 'percentOnly',
            updatedAt: '2026-12-03T22:00:00.000Z',
          },
        },
      ],
    });

    expect(res).toEqual({
      synced: false,
      skipped: true,
      reason: 'network down',
      accepted: 0,
      stored: false,
      samples: 1,
    });
  });
});
