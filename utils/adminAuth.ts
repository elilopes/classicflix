import { auth } from '../firebase';

export const PRIMARY_ADMIN_EMAIL = 'liclopes@gmail.com';
export const ADMIN_WIKIPEDIA_USERNAMES = ['elilopes'] as const;
export const ADMIN_AUTH_UPDATED_EVENT = 'classicflix-admin-auth-updated';

export type AdminTab =
  | 'delete'
  | 'tv_copyright'
  | 'pd_search'
  | 'wikidata_descriptions'
  | 'wikidata_audit'
  | 'wikidata_titles'
  | 'video_sources';

export const normalizeWikiUsername = (raw: unknown): string =>
  String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();

export const isClassicFlixAdminUser = (user: any): boolean => {
  if (!user) return false;

  const email = String(user.email || '').trim().toLowerCase();
  if (email === PRIMARY_ADMIN_EMAIL) {
    return true;
  }

  if (user.provider === 'wikipedia') {
    const candidates = [
      user.user_metadata?.wiki_username,
      user.displayName,
      user.user_metadata?.full_name,
    ];
    for (const candidate of candidates) {
      const normalized = normalizeWikiUsername(candidate);
      if (normalized && (ADMIN_WIKIPEDIA_USERNAMES as readonly string[]).includes(normalized)) {
        return true;
      }
    }
    const wikiId = String(user.userid || user.id || '').trim().toLowerCase();
    if (wikiId === 'wiki_elilopes' || email === 'elilopes@wikipedia.org') {
      return true;
    }
  }

  return false;
};

export const getAdminActorLabel = (user: any): string => {
  if (!user) return '';
  if (user.provider === 'wikipedia') {
    const uname = String(user.user_metadata?.wiki_username || user.displayName || '').replace(/^@+/, '');
    if (uname) return `@${uname}`;
  }
  return String(user.email || user.displayName || '');
};

export const getStoredClassicFlixUser = (): any | null => {
  try {
    const raw = localStorage.getItem('classicflix_user');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

export const hasVerifiedWikiBackendCredential = (user?: any): boolean => {
  const target = user ?? getStoredClassicFlixUser();
  if (!target || target.provider !== 'wikipedia') return false;
  return Boolean(
    (typeof target.accessToken === 'string' && target.accessToken.trim()) ||
      (typeof target.adminSessionToken === 'string' && target.adminSessionToken.trim())
  );
};

export const notifyAdminAuthUpdated = (): void => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ADMIN_AUTH_UPDATED_EVENT));
  }
};

export const hasClientAdminSession = (): boolean => {
  if (auth.currentUser && isClassicFlixAdminUser({ email: auth.currentUser.email })) {
    return true;
  }
  const stored = getStoredClassicFlixUser();
  return isClassicFlixAdminUser(stored);
};

export const buildAdminRequestInit = async (init: RequestInit = {}): Promise<RequestInit> => {
  const headers = new Headers(init.headers || {});
  headers.set('X-Requested-With', 'ClassicFlixAdmin');

  const fbUser = auth.currentUser;
  if (fbUser && isClassicFlixAdminUser({ email: fbUser.email })) {
    const token = await fbUser.getIdToken();
    headers.set('Authorization', `Bearer ${token}`);
    return {
      ...init,
      headers,
      credentials: 'same-origin',
    };
  }

  const stored = getStoredClassicFlixUser();
  if (isClassicFlixAdminUser(stored)) {
    if (stored?.provider === 'wikipedia') {
      if (typeof stored.accessToken === 'string' && stored.accessToken.trim()) {
        headers.set('Authorization', `Wikimedia ${stored.accessToken.trim()}`);
      } else if (typeof stored.adminSessionToken === 'string' && stored.adminSessionToken.trim()) {
        headers.set('Authorization', `ClassicFlixAdmin ${stored.adminSessionToken.trim()}`);
      }
    }
    return {
      ...init,
      headers,
      credentials: 'same-origin',
    };
  }

  throw new Error(
    'Entre com uma conta administradora autorizada (liclopes@gmail.com ou Wikipedia @Elilopes).'
  );
};
