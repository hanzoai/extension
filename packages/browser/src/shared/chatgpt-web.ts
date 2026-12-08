/**
 * ChatGPT sign-in state and plan for the popup's own account panel.
 *
 * Nothing here submits a prompt to chatgpt.com, and nothing here is reachable
 * over ZAP: HIP-1350 keeps browser logins view-only.
 */

export interface ChatGptSession {
  authenticated: boolean;
  user?: {
    id?: string;
    name?: string;
    email?: string;
    image?: string;
  };
  accessToken?: string;
  expires?: string;
  planType?: string;
  error?: string;
}

export interface ChatGptWindow {
  usedPercent: number;
  resetsAt?: string;
  windowMinutes?: number;
}

export interface ChatGptAdditionalLimit {
  id: string;
  title: string;
  primaryWindow?: ChatGptWindow;
  secondaryWindow?: ChatGptWindow;
}

export interface ChatGptCreditsInfo {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string;
  approxLocalMessages?: [number, number];
  approxCloudMessages?: [number, number];
  resetCreditsAvailable?: number;
}

export interface ChatGptSubscriptionInfo {
  plan?: string;
  active?: boolean;
  billingPeriod?: string;
  renewsAt?: string;
  expiresAt?: string;
}

export interface ChatGptUsageInfo {
  planType?: string;
  limitReached?: boolean;
  primaryWindow?: ChatGptWindow;
  secondaryWindow?: ChatGptWindow;
  codeReviewWindow?: ChatGptWindow;
  additionalLimits?: ChatGptAdditionalLimit[];
  credits?: ChatGptCreditsInfo;
  modelUsage?: Record<string, { available: boolean; availableAt?: string | null; creditsWouldEnable?: boolean }>;
  subscription?: ChatGptSubscriptionInfo;
}

/** Check if user has an active session on chatgpt.com */
export async function getChatGptSession(): Promise<ChatGptSession> {
  const toSession = (data: any): ChatGptSession => ({
    authenticated: true,
    user: data.user ? {
      id: data.user.id || '',
      name: data.user.name || '',
      email: data.user.email || '',
      image: data.user.image || data.user.picture,
    } : undefined,
    accessToken: data.accessToken,
    expires: data.expires,
    planType: data.planType || data.plan_type || 'plus',
  });

  try {
    // Check if any chatgpt tab is open first
    if (typeof chrome !== 'undefined' && chrome.tabs?.query && chrome.scripting?.executeScript) {
      try {
        const tabs = await chrome.tabs.query({ url: '*://chatgpt.com/*' });
        if (tabs.length > 0 && tabs[0].id) {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tabs[0].id },
            func: async () => {
              try {
                const res = await fetch('/api/auth/session');
                if (!res.ok) return null;
                return await res.json();
              } catch {
                return null;
              }
            },
          });
          const data = results?.[0]?.result;
          if (data?.accessToken) return toSession(data);
        }
      } catch { /* fall through to direct background fetch */ }
    }

    // Direct background fetch fallback
    const res = await fetch('https://chatgpt.com/api/auth/session', {
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });

    if (!res.ok) {
      return {
        authenticated: false,
        error: res.status === 401 || res.status === 403
          ? 'Not signed in to chatgpt.com'
          : `HTTP ${res.status}`,
      };
    }

    const data = await res.json();
    if (!data?.accessToken) {
      return { authenticated: false, error: 'No active session token on chatgpt.com' };
    }

    return toSession(data);
  } catch (err: any) {
    return {
      authenticated: false,
      error: err?.message || 'Failed to reach chatgpt.com',
    };
  }
}

const toWhamWindow = (w?: any): ChatGptWindow | undefined => {
  if (!w || typeof w.used_percent !== 'number') return undefined;
  return {
    usedPercent: w.used_percent,
    windowMinutes: w.limit_window_seconds ? Math.round(w.limit_window_seconds / 60) : undefined,
    resetsAt: w.reset_at ? new Date(w.reset_at * 1000).toISOString() : undefined,
  };
};

const toTuple = (v: unknown): [number, number] | undefined =>
  Array.isArray(v) && v.length >= 2 && typeof v[0] === 'number' && typeof v[1] === 'number'
    ? [v[0], v[1]]
    : undefined;

/** Parse raw /backend-api/wham/usage JSON into structured Codex + ChatGPT Web usage. */
export function parseChatGptWhamUsage(body: any, subscription?: ChatGptSubscriptionInfo): ChatGptUsageInfo {
  const additionalLimits: ChatGptAdditionalLimit[] = [];
  if (Array.isArray(body?.additional_rate_limits)) {
    for (const item of body.additional_rate_limits) {
      const pw = toWhamWindow(item?.rate_limit?.primary_window);
      const sw = toWhamWindow(item?.rate_limit?.secondary_window);
      if (!pw && !sw) continue;
      const title = String(item.limit_name || item.metered_feature || 'Additional').trim();
      const id = String(item.metered_feature || title).toLowerCase().replace(/[^a-z0-9]+/g, '_');
      additionalLimits.push({ id, title, primaryWindow: pw, secondaryWindow: sw });
    }
  }

  const rawModelUsage = body?.model_usage && typeof body.model_usage === 'object' ? body.model_usage : null;
  let modelUsage: ChatGptUsageInfo['modelUsage'];
  if (rawModelUsage) {
    const entries: Array<[string, { available: boolean; availableAt?: string | null; creditsWouldEnable?: boolean }]> = [];
    for (const [k, v] of Object.entries(rawModelUsage)) {
      if (!v || typeof v !== 'object') continue;
      const mv = v as Record<string, any>;
      entries.push([k, {
        available: Boolean(mv.available),
        availableAt: typeof mv.available_at === 'string' || mv.available_at === null ? mv.available_at : undefined,
        creditsWouldEnable: typeof mv.credits_would_enable === 'boolean' ? mv.credits_would_enable : undefined,
      }]);
    }
    if (entries.length) modelUsage = Object.fromEntries(entries);
  }

  const rawCredits = body?.credits;
  const resetCreditsAvailable =
    typeof body?.rate_limit_reset_credits?.available_count === 'number'
      ? body.rate_limit_reset_credits.available_count
      : undefined;
  const credits: ChatGptCreditsInfo | undefined = rawCredits && typeof rawCredits === 'object'
    ? {
        hasCredits: Boolean(rawCredits.has_credits),
        unlimited: Boolean(rawCredits.unlimited),
        balance: String(rawCredits.balance ?? '0'),
        approxLocalMessages: toTuple(rawCredits.approx_local_messages),
        approxCloudMessages: toTuple(rawCredits.approx_cloud_messages),
        resetCreditsAvailable,
      }
    : undefined;

  return {
    planType: body?.plan_type || subscription?.plan || 'plus',
    limitReached: typeof body?.rate_limit?.limit_reached === 'boolean' ? body.rate_limit.limit_reached : undefined,
    primaryWindow: toWhamWindow(body?.rate_limit?.primary_window),
    secondaryWindow: toWhamWindow(body?.rate_limit?.secondary_window),
    codeReviewWindow: toWhamWindow(body?.code_review_rate_limit?.primary_window),
    ...(additionalLimits.length ? { additionalLimits } : {}),
    ...(credits ? { credits } : {}),
    ...(modelUsage ? { modelUsage } : {}),
    ...(subscription ? { subscription } : {}),
  };
}

/** Parse /backend-api/accounts/check/v4-2023-04-27 into active subscription metadata. */
export function parseChatGptAccountCheck(body: any): ChatGptSubscriptionInfo | undefined {
  const accounts = body?.accounts;
  if (!accounts || typeof accounts !== 'object') return undefined;
  const pick = (entry: any) => entry?.entitlement;
  const firstKey = Object.keys(accounts).find((k) => k !== 'default' && pick(accounts[k])) ?? 'default';
  const entry = accounts[firstKey] || accounts.default;
  const ent = pick(entry);
  if (!ent && !entry?.account?.plan_type) return undefined;
  return {
    plan: ent?.subscription_plan || entry?.account?.plan_type || undefined,
    active: typeof ent?.has_active_subscription === 'boolean' ? ent.has_active_subscription : undefined,
    billingPeriod: ent?.billing_period || undefined,
    renewsAt: ent?.renews_at || undefined,
    expiresAt: ent?.expires_at || undefined,
  };
}

/** Best-effort ChatGPT Web subscription lookup (returns undefined on 401/404/error). */
export async function getChatGptSubscription(
  headers: Record<string, string>,
  timeoutMs = 10_000,
): Promise<ChatGptSubscriptionInfo | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27', {
      headers,
      credentials: 'include',
      signal: controller.signal,
    });
    if (!res.ok) return undefined;
    return parseChatGptAccountCheck(await res.json());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch detailed usage and rate limits from ChatGPT backend */
export async function getChatGptUsage(): Promise<ChatGptUsageInfo | null> {
  try {
    const session = await getChatGptSession().catch(() => null);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (session?.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
    const [res, subscription] = await Promise.all([
      fetch('https://chatgpt.com/backend-api/wham/usage', {
        headers,
        credentials: 'include',
      }),
      session?.authenticated ? getChatGptSubscription(headers) : Promise.resolve(undefined),
    ]);
    if (!res.ok) {
      if (subscription || session?.authenticated) {
        return { planType: subscription?.plan || session?.planType || 'plus', subscription };
      }
      return null;
    }
    const body = await res.json();
    return parseChatGptWhamUsage(body, subscription);
  } catch {
    return null;
  }
}
