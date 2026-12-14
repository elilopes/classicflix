/**
 * Wikipedia / Wikimedia OAuth 2.0 Client Service
 * Compliant with Wikimedia OAuth 2.0 standards and AI Studio OAuth guidelines.
 */

export interface WikipediaUser {
  id: string;
  userid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  provider: 'wikipedia';
  authMethod?: 'oauth' | 'oauth_token' | 'bot_password' | 'quick_verify';
  user_metadata: {
    full_name: string;
    avatar_url: string;
    wiki_username: string;
    wiki_sub?: string;
    edit_count?: number;
    registered?: string;
    groups?: string[];
  };
  accessToken?: string;
  adminSessionToken?: string;
  expiresIn?: number;
}

export interface WikipediaAuthUrlResponse {
  configured: boolean;
  hasClientId?: boolean;
  hasClientSecret?: boolean;
  url?: string;
  redirectUri: string;
  clientId?: string;
  setupUrl?: string;
  devCallbackUrl?: string;
  sharedCallbackUrl?: string;
  message?: string;
}

export interface WikipediaOAuthStatus {
  configured: boolean;
  hasClientId: boolean;
  hasClientSecret: boolean;
  authenticated: boolean;
  username: string | null;
  authMethod?: 'oauth' | 'bot_password' | null;
  setupUrl?: string;
  devCallbackUrl?: string;
  sharedCallbackUrl?: string;
}

/**
 * Fetch OAuth URL and configuration status from server
 */
export const getWikipediaAuthUrl = async (): Promise<WikipediaAuthUrlResponse> => {
  const redirectUri = `${window.location.origin}/auth/wikipedia/callback`;
  const response = await fetch(`/api/auth/wikipedia/url?redirect_uri=${encodeURIComponent(redirectUri)}`);
  if (!response.ok) {
    throw new Error('Falha ao obter URL de autenticação da Wikipedia');
  }
  return await response.json();
};

/**
 * Check Wikimedia OAuth configuration & active cookie/header session status
 */
export const getWikipediaOAuthStatus = async (): Promise<WikipediaOAuthStatus> => {
  const headers: Record<string, string> = {};
  try {
    const raw = localStorage.getItem('classicflix_user');
    if (raw) {
      const stored = JSON.parse(raw);
      if (stored?.provider === 'wikipedia') {
        if (typeof stored.accessToken === 'string' && stored.accessToken.trim()) {
          headers.Authorization = `Wikimedia ${stored.accessToken.trim()}`;
        } else if (typeof stored.adminSessionToken === 'string' && stored.adminSessionToken.trim()) {
          headers.Authorization = `ClassicFlixAdmin ${stored.adminSessionToken.trim()}`;
        }
      }
    }
  } catch {
    // ignore storage read error
  }
  const response = await fetch('/api/auth/wikipedia/status', {
    headers,
    credentials: 'same-origin',
  });
  if (!response.ok) {
    throw new Error('Falha ao verificar status OAuth da Wikipedia');
  }
  return await response.json();
};

/**
 * Authenticate with a real Wikimedia OAuth 2.0 Access Token (Owner-Only Consumer or Bearer Token)
 */
export const loginWithWikipediaToken = async (accessToken: string): Promise<WikipediaUser> => {
  const response = await fetch('/api/auth/wikipedia/token-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ accessToken }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.success || !result.user) {
    throw new Error(result.error || 'Token OAuth da Wikimedia inválido ou expirado');
  }
  return result.user;
};

/**
 * Authenticate with a real Wikimedia BotPassword (Usuario@NomeDoBot + Senha de Bot)
 */
export const loginWithWikipediaBotPassword = async (
  username: string,
  password: string
): Promise<WikipediaUser> => {
  const response = await fetch('/api/auth/wikipedia/bot-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ username, password }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.success || !result.user) {
    throw new Error(result.error || 'Falha ao autenticar BotPassword na Wikimedia');
  }
  return result.user;
};

/**
 * Clear Wikimedia OAuth server cookie session
 */
export const logoutWikipediaOAuth = async (): Promise<void> => {
  try {
    await fetch('/api/auth/wikipedia/logout', { method: 'POST', credentials: 'same-origin' });
  } catch (e) {
    console.warn('Erro ao limpar sessão OAuth da Wikipedia:', e);
  }
};

/**
 * Direct verification of Wikipedia username via public Wikimedia API
 * Allows immediate interactive profile lookup (non-privileged)
 */
export const verifyWikipediaUser = async (username: string): Promise<WikipediaUser> => {
  const response = await fetch('/api/auth/wikipedia/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username })
  });

  const result = await response.json();
  if (!response.ok || !result.success) {
    throw new Error(result.error || 'Usuário da Wikipedia não encontrado');
  }

  return result.user;
};

/**
 * Saves Wikipedia user to local storage and syncs with Supabase if possible
 */
export const saveWikipediaUser = async (user: WikipediaUser) => {
  try {
    localStorage.setItem('classicflix_user', JSON.stringify(user));
  } catch (e) {
    console.error('Erro ao salvar no localStorage:', e);
  }

  // Attempt to sync with Supabase public.users
  try {
    const { getSupabase } = await import('./bd');
    const sb = await getSupabase();
    if (sb) {
      await sb.from('users').upsert({
        userid: user.userid,
        email: user.email,
        nome: user.displayName
      }, { onConflict: 'userid' });
    }
  } catch (dbErr) {
    console.warn('Aviso ao sincronizar usuário Wikipedia no banco de dados:', dbErr);
  }
};
