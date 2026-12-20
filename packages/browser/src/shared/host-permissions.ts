/**
 * Request host permissions synchronously inside a user-gesture click handler.
 * Firefox MV3 keeps manifest `host_permissions` ungranted until a user gesture;
 * invoking `permissions.request()` synchronously before any `await` preserves
 * user activation and resolves `true` immediately when already granted.
 */

export const HANZO_CORE_ORIGINS = [
  'https://hanzo.ai/*',
  'https://api.hanzo.ai/*',
] as const;

export const HANZO_ALL_ORIGINS = ['<all_urls>'] as const;

export interface PermissionsLike {
  request?(perms: { origins: string[] }): Promise<boolean> | boolean;
  contains?(perms: { origins: string[] }): Promise<boolean> | boolean;
}

const ask = (api: PermissionsLike, origins: readonly string[]): Promise<boolean> => {
  try {
    return Promise.resolve(api.request!({ origins: [...origins] })).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
};

export function requestHanzoHostPermissions(
  perms?: PermissionsLike | null,
): Promise<boolean> {
  const api =
    perms !== undefined
      ? perms
      : ((globalThis as any).browser?.permissions ??
          (globalThis as any).chrome?.permissions);
  if (!api?.request) return Promise.resolve(true);
  return ask(api, HANZO_ALL_ORIGINS).then((ok) => ok || ask(api, HANZO_CORE_ORIGINS));
}
