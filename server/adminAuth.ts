import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { Request, Response, NextFunction } from "express";

export const ADMIN_EMAILS = new Set(["liclopes@gmail.com"]);
export const ADMIN_WIKIPEDIA_USERNAMES = new Set(["elilopes"]);
export const WIKI_OAUTH_COOKIE = "classicflix_wiki_oauth";
export const WIKI_ADMIN_SESSION_COOKIE = "classicflix_wiki_admin_session";

const DEFAULT_FIREBASE_WEB_API_KEY =
  process.env.FIREBASE_WEB_API_KEY || "AIzaSyBLtswBOdch7tmJ1yySKi-S0HG7j_ZkSP0";

// Ephemeral fallback key keeps HMAC session signing safe without any hardcoded secret literal.
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString("hex");

const getSessionSigningSecret = (): string =>
  process.env.SESSION_SECRET ||
  process.env.WIKIPEDIA_CLIENT_SECRET ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  EPHEMERAL_SESSION_SECRET;

export interface AdminActor {
  provider: "firebase" | "wikipedia";
  email: string;
  username: string | null;
}

interface WikiOAuthCookiePayload {
  accessToken: string;
  refreshToken?: string;
  username?: string;
  expiresAt?: number;
}

interface SignedWikiAdminPayload {
  username: string;
  email: string;
  exp: number;
}

interface CachedWikiProfile {
  username: string;
  email: string;
  blocked: boolean;
  sub?: string;
  editcount?: number;
  registered?: string;
  groups?: string[];
  expiresAt: number;
}

const wikiProfileCache = new Map<string, CachedWikiProfile>();
const WIKI_CACHE_TTL_MS = 3 * 60 * 1000;

export const normalizeWikiUsername = (raw: unknown): string =>
  String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();

const getFirebaseWebApiKey = (): string => {
  if (process.env.FIREBASE_WEB_API_KEY) {
    return process.env.FIREBASE_WEB_API_KEY;
  }
  try {
    const configPath = path.resolve(process.cwd(), "firebase-applet-config.json");
    const raw = fs.readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.apiKey === "string" && parsed.apiKey.trim()) {
      return parsed.apiKey.trim();
    }
  } catch {
    // Fallback below
  }
  return DEFAULT_FIREBASE_WEB_API_KEY;
};

export const parseCookieHeader = (cookieHeader?: string): Record<string, string> => {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
};

export const createSignedWikiAdminToken = (params: {
  username: string;
  email: string;
  ttlMs?: number;
}): string => {
  const ttlMs = params.ttlMs ?? 12 * 60 * 60 * 1000;
  const payload: SignedWikiAdminPayload = {
    username: params.username,
    email: params.email,
    exp: Date.now() + ttlMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSigningSecret())
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sig}`;
};

export const verifySignedWikiAdminToken = (token?: string | null): SignedWikiAdminPayload | null => {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return null;

  try {
    const expectedSig = crypto
      .createHmac("sha256", getSessionSigningSecret())
      .update(payloadB64)
      .digest("base64url");
    const sigBuf = Buffer.from(sigB64, "utf-8");
    const expectedBuf = Buffer.from(expectedSig, "utf-8");
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as SignedWikiAdminPayload;
    if (!parsed?.username || !parsed?.exp || Date.now() >= parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

export const getWikiOAuthSessionFromReq = (req?: Request): WikiOAuthCookiePayload | null => {
  if (!req) return null;
  const authHeader = req.headers.authorization || "";
  const headerTokenMatch = authHeader.match(/^Wikimedia\s+(.+)$/i);
  if (headerTokenMatch?.[1]?.trim()) {
    return {
      accessToken: headerTokenMatch[1].trim(),
    };
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const raw = cookies[WIKI_OAUTH_COOKIE];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8")) as WikiOAuthCookiePayload;
    if (!parsed?.accessToken || typeof parsed.accessToken !== "string") return null;
    if (parsed.expiresAt && Date.now() >= parsed.expiresAt) return null;
    return parsed;
  } catch {
    return null;
  }
};

export const getSignedWikiAdminFromReq = (req?: Request): SignedWikiAdminPayload | null => {
  if (!req) return null;
  const authHeader = req.headers.authorization || "";
  const headerMatch = authHeader.match(/^ClassicFlixAdmin\s+(.+)$/i);
  if (headerMatch?.[1]?.trim()) {
    return verifySignedWikiAdminToken(headerMatch[1].trim());
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const rawCookie = cookies[WIKI_ADMIN_SESSION_COOKIE];
  if (!rawCookie) return null;
  return verifySignedWikiAdminToken(rawCookie);
};

const isMutationMethod = (method: string): boolean => {
  const upper = method.toUpperCase();
  return upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE";
};

const passesCookieCsrfGuard = (req: Request): boolean => {
  const customHeader = req.get("x-requested-with");
  if (customHeader === "ClassicFlixAdmin") {
    return true;
  }
  const host = (req.get("x-forwarded-host") || req.get("host") || "").split(",")[0].trim().toLowerCase();
  const originOrReferer = req.get("origin") || req.get("referer") || "";
  if (host && originOrReferer) {
    try {
      const parsed = new URL(originOrReferer);
      return parsed.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return false;
};

export async function verifyWikimediaAccessToken(
  accessToken: string,
  cookieExpiresAt?: number
): Promise<Omit<CachedWikiProfile, "expiresAt"> | null> {
  const tokenHash = crypto.createHash("sha256").update(accessToken).digest("hex");
  const cached = wikiProfileCache.get(tokenHash);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      username: cached.username,
      email: cached.email,
      blocked: cached.blocked,
      sub: cached.sub,
      editcount: cached.editcount,
      registered: cached.registered,
      groups: cached.groups,
    };
  }

  const profileRes = await fetch("https://meta.wikimedia.org/w/rest.php/oauth2/resource/profile", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "ClassicFlix/1.0 (https://classicflix.app; mailto:liclopes@gmail.com)",
    },
    signal: AbortSignal.timeout(10000),
  });

  if (!profileRes.ok) {
    wikiProfileCache.delete(tokenHash);
    return null;
  }

  const profile = (await profileRes.json().catch(() => null)) as any;
  const username = typeof profile?.username === "string" ? profile.username.trim() : "";
  if (!username) return null;

  const email =
    typeof profile?.email === "string" && profile.email.trim()
      ? profile.email.trim().toLowerCase()
      : `${normalizeWikiUsername(username)}@wikipedia.org`;
  const blocked = Boolean(profile?.blocked);

  if (wikiProfileCache.size > 200) {
    const now = Date.now();
    for (const [k, v] of wikiProfileCache.entries()) {
      if (v.expiresAt <= now) wikiProfileCache.delete(k);
    }
  }
  const ttlCap = cookieExpiresAt
    ? Math.min(cookieExpiresAt, Date.now() + WIKI_CACHE_TTL_MS)
    : Date.now() + WIKI_CACHE_TTL_MS;
  const entry: CachedWikiProfile = {
    username,
    email,
    blocked,
    sub: profile?.sub ? String(profile.sub) : undefined,
    editcount: typeof profile?.editcount === "number" ? profile.editcount : undefined,
    registered: typeof profile?.registered === "string" ? profile.registered : undefined,
    groups: Array.isArray(profile?.groups) ? profile.groups : undefined,
    expiresAt: ttlCap,
  };
  wikiProfileCache.set(tokenHash, entry);

  return {
    username: entry.username,
    email: entry.email,
    blocked: entry.blocked,
    sub: entry.sub,
    editcount: entry.editcount,
    registered: entry.registered,
    groups: entry.groups,
  };
}

export const getAdminActor = (req: Request): AdminActor | null => {
  return ((req as any).adminActor as AdminActor | undefined) || null;
};

export async function verifyClassicFlixAdmin(req: Request, res: Response, next: NextFunction) {
  const authorization = req.headers.authorization || "";
  const firebaseMatch = authorization.match(/^Bearer\s+(.+)$/i);

  if (firebaseMatch) {
    const apiKey = getFirebaseWebApiKey();
    if (!apiKey) {
      return res.status(503).json({ error: "Chave Web do Firebase não encontrada no servidor." });
    }
    try {
      const lookupResponse = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: firebaseMatch[1] }),
          signal: AbortSignal.timeout(10000),
        }
      );
      const lookup = (await lookupResponse.json().catch(() => ({}))) as any;
      const firebaseUser = lookup?.users?.[0];

      if (!lookupResponse.ok || !firebaseUser) {
        return res.status(401).json({ error: "Token Firebase inválido ou expirado." });
      }
      const email = String(firebaseUser.email || "").trim().toLowerCase();
      if (firebaseUser.disabled === true || firebaseUser.emailVerified !== true || !ADMIN_EMAILS.has(email)) {
        return res.status(403).json({ error: "Esta conta não tem permissão administrativa no ClassicFlix." });
      }

      (req as any).adminActor = {
        provider: "firebase",
        email,
        username: null,
      } satisfies AdminActor;
      return next();
    } catch (error) {
      console.error("[Admin Auth] Firebase token verification failed:", error);
      return res.status(503).json({ error: "Não foi possível validar a autenticação agora." });
    }
  }

  const wikiSession = getWikiOAuthSessionFromReq(req);
  const usingWikiAuthHeader = /^Wikimedia\s+/i.test(authorization);
  if (wikiSession) {
    if (!usingWikiAuthHeader && isMutationMethod(req.method) && !passesCookieCsrfGuard(req)) {
      return res.status(403).json({ error: "Solicitação administrativa bloqueada pela verificação de origem." });
    }
    try {
      const profile = await verifyWikimediaAccessToken(wikiSession.accessToken, wikiSession.expiresAt);
      if (!profile) {
        return res.status(401).json({
          error:
            "Sessão OAuth da Wikipedia expirada ou inválida. Conecte @Elilopes novamente via Wikipedia OAuth 2.0 ou Token OAuth.",
        });
      }
      if (profile.blocked || !ADMIN_WIKIPEDIA_USERNAMES.has(normalizeWikiUsername(profile.username))) {
        return res.status(403).json({
          error: "Esta conta da Wikipedia não tem permissão administrativa no ClassicFlix.",
        });
      }

      (req as any).adminActor = {
        provider: "wikipedia",
        email: profile.email,
        username: profile.username,
      } satisfies AdminActor;
      return next();
    } catch (error) {
      console.error("[Admin Auth] Wikimedia OAuth verification failed:", error);
      return res.status(503).json({ error: "Não foi possível validar a sessão OAuth da Wikipedia agora." });
    }
  }

  const signedWikiSession = getSignedWikiAdminFromReq(req);
  const usingSignedHeader = /^ClassicFlixAdmin\s+/i.test(authorization);
  if (signedWikiSession) {
    if (!usingSignedHeader && isMutationMethod(req.method) && !passesCookieCsrfGuard(req)) {
      return res.status(403).json({ error: "Solicitação administrativa bloqueada pela verificação de origem." });
    }
    if (!ADMIN_WIKIPEDIA_USERNAMES.has(normalizeWikiUsername(signedWikiSession.username))) {
      return res.status(403).json({
        error: "Esta conta da Wikipedia não tem permissão administrativa no ClassicFlix.",
      });
    }
    (req as any).adminActor = {
      provider: "wikipedia",
      email: signedWikiSession.email,
      username: signedWikiSession.username,
    } satisfies AdminActor;
    return next();
  }

  return res.status(401).json({
    error:
      "Autenticação administrativa necessária. Entre com Google (liclopes@gmail.com) ou valide @Elilopes via OAuth 2.0, Token OAuth Wikimedia ou BotPassword.",
  });
}
