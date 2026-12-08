export interface UsageWindowLike {
  usedPercent: number;
  resetsAt?: string;
}

export interface ProviderUsageLike {
  providerId: string;
  displayName: string;
  color?: string;
  snapshot?: {
    primary?: UsageWindowLike;
    secondary?: UsageWindowLike;
    extraRateWindows?: Array<{ id?: string; title: string; window?: UsageWindowLike }>;
    identity?: { plan?: string };
    subscriptionRenewsAt?: string;
  };
  meta?: {
    limitReached?: boolean;
    modelUsage?: Record<string, { available: boolean; availableAt?: string | null }>;
    credits?: {
      hasCredits?: boolean;
      unlimited?: boolean;
      balance?: string;
      approxLocalMessages?: [number, number];
      approxCloudMessages?: [number, number];
    };
    subscription?: { plan?: string; billingPeriod?: string; renewsAt?: string };
  };
  error?: string;
}

export function resetLabel(iso?: string): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resets now';
  const m = Math.round(ms / 60000);
  if (m < 60) return `resets in ${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `resets in ${h}h`;
  return `resets in ${Math.round(h / 24)}d`;
}

export function resetSummary(p: ProviderUsageLike): string {
  const s = p.snapshot;
  const parts: string[] = [];
  const pReset = resetLabel(s?.primary?.resetsAt);
  const sReset = resetLabel(s?.secondary?.resetsAt);
  if (pReset) parts.push(`5h ${pReset}`);
  if (sReset) parts.push(`7d ${sReset}`);
  return parts.join(' · ');
}

export function providerMetaLine(p: ProviderUsageLike): string {
  const parts: string[] = [];
  const models = p.meta?.modelUsage ? Object.entries(p.meta.modelUsage) : [];
  const activeModels = models.filter(([, v]) => v?.available).map(([k]) => k);
  if (activeModels.length) parts.push(`${activeModels.slice(0, 2).join(', ')} ready`);
  const sub = p.meta?.subscription;
  if (sub?.billingPeriod) parts.push(sub.billingPeriod);
  const renews = sub?.renewsAt || p.snapshot?.subscriptionRenewsAt;
  if (renews) {
    const d = new Date(renews);
    if (Number.isFinite(d.getTime())) parts.push(`renews ${d.toLocaleDateString()}`);
  }
  const c = p.meta?.credits;
  if (c?.approxLocalMessages && c.approxLocalMessages[1] > 0) {
    parts.push(`${c.approxLocalMessages[0]}/${c.approxLocalMessages[1]} msgs`);
  } else if (c?.hasCredits && c.balance && c.balance !== '0') {
    parts.push(`${c.balance} credits`);
  }
  return parts.join(' · ');
}

function lane(label: string, w: UsageWindowLike | undefined, color: string | undefined, esc: (s: string) => string): string {
  if (!w || typeof w.usedPercent !== 'number') return '';
  const pct = Math.max(0, Math.min(100, Math.round(w.usedPercent)));
  return `<div class="usage-lane" style="display:grid;grid-template-columns:66px minmax(0,1fr) 34px;align-items:center;gap:8px;font-size:11px;margin-top:4px;"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-muted,#888);">${esc(label)}</span><span style="height:6px;border-radius:3px;background:var(--surface-2,#222);overflow:hidden;"><span style="display:block;height:100%;width:${pct}%;background:${color || 'var(--accent,#d97757)'};"></span></span><span style="text-align:right;">${pct}%</span></div>`;
}

export function renderUsageRows(providers: ProviderUsageLike[], esc: (s: string) => string): string {
  return providers
    .map((p) => {
      const s = p.snapshot;
      const extras = (s?.extraRateWindows ?? []).map((x) => lane(x.title, x.window, p.color, esc)).join('');
      const meta = providerMetaLine(p);
      const resets = resetSummary(p);
      const subLine = [resets, meta].filter(Boolean).join(' · ');
      const body = p.error
        ? `<div style="font-size:11px;color:var(--text-muted,#888);margin-top:4px;">${esc(p.error)}</div>`
        : `${lane('Session', s?.primary, p.color, esc)}${lane('Weekly', s?.secondary, p.color, esc)}${extras}${subLine ? `<div style="font-size:10px;color:var(--text-muted,#888);margin-top:3px;">${esc(subLine)}</div>` : ''}`;
      const plan = s?.identity?.plan;
      return `<div class="usage-row" style="padding:8px;border:1px solid var(--border,#2a2a2a);border-radius:8px;"><div style="display:grid;grid-auto-flow:column;justify-content:start;align-items:center;gap:6px;"><span style="width:8px;height:8px;border-radius:50%;background:${p.color || '#888'};"></span><strong style="font-size:12px;">${esc(p.displayName)}</strong>${plan ? `<span style="font-size:10px;color:var(--text-muted,#888);">${esc(plan)}</span>` : ''}</div>${body}</div>`;
    })
    .join('');
}
