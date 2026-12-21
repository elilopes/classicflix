import express, { type Request, type Response, type NextFunction } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import WBEdit from "wikibase-edit";
import { translateTextNode } from "./translateRoutes.ts";
import { verifyClassicFlixAdmin, WIKI_OAUTH_COOKIE } from "./adminAuth.ts";

const JOB_KEY = "wikidata_titles";
const BATCH_SIZE = 35;
const BATCH_DELAY_MS = 1400;
const MAX_ATTEMPTS = 5;
const MAX_TRANSIENT_ATTEMPTS = 8;

const LANGUAGE_QID_TO_WIKIMEDIA: Record<string, string> = {
  Q1860: "en",
  Q5146: "pt",
  Q150: "fr",
  Q652: "it",
  Q188: "de",
  Q1321: "es",
  Q7737: "ru",
  Q5287: "ja",
  Q7411: "nl",
  Q9027: "sv",
  Q9035: "da",
  Q9043: "no",
  Q809: "pl",
  Q9056: "cs",
  Q9067: "hu",
  Q1412: "fi",
  Q7850: "zh",
  Q9176: "ko",
  Q1568: "hi",
  Q256: "tr",
  Q13955: "ar",
  Q9288: "he",
  Q7913: "ro",
  Q9129: "el",
  Q8798: "uk",
  Q9142: "ga",
  Q9240: "id",
  Q9199: "vi",
  Q9217: "th",
};

type QueueItem = { wikidataid: string; attempts: number };
type WikiOAuthWriteSession = { accessToken: string; username?: string; expiresAt?: number };
type P1476SyncState = {
  running: boolean;
  cancelRequested: boolean;
  total: number;
  checked: number;
  added: number;
  addedFromWiki: number;
  alreadyHadP1476: number;
  noMulLabel: number;
  updatedMovies: number;
  errors: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastMessage: string;
  lastError: string | null;
};

let workerPromise: Promise<void> | null = null;
let pauseRequested = false;
let wbEditInstance: any = null;
let activeOAuthWriteSession: WikiOAuthWriteSession | null = null;
let p1476SyncPromise: Promise<void> | null = null;
const p1476SyncState: P1476SyncState = {
  running: false,
  cancelRequested: false,
  total: 0,
  checked: 0,
  added: 0,
  addedFromWiki: 0,
  alreadyHadP1476: 0,
  noMulLabel: 0,
  updatedMovies: 0,
  errors: 0,
  startedAt: null,
  finishedAt: null,
  lastMessage: "",
  lastError: null,
};

const requestWindows = new Map<string, { startedAt: number; count: number }>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const hasWikidataBotCredentials = (): boolean =>
  Boolean((process.env.WIKIDATA_BOT_USER || "").trim() && (process.env.WIKIDATA_BOT_PASS || "").trim());

const getWbEdit = () => {
  const user = (process.env.WIKIDATA_BOT_USER || "").trim();
  const pass = (process.env.WIKIDATA_BOT_PASS || "").trim();
  if (!user || !pass) {
    throw new Error("Credenciais do Bot Wikidata (WIKIDATA_BOT_USER / WIKIDATA_BOT_PASS) não configuradas.");
  }
  if (!wbEditInstance) {
    wbEditInstance = WBEdit({
      instance: "https://www.wikidata.org",
      credentials: { username: user, password: pass },
      userAgent: "ClassicFlix/1.0 (https://classicflix.app; mailto:liclopes@gmail.com)",
      maxlag: 10,
    });
  }
  return wbEditInstance;
};

const parseCookieHeader = (cookieHeader?: string): Record<string, string> => {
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

const getWikiOAuthSessionFromReq = (req?: Request): WikiOAuthWriteSession | null => {
  if (!req) return null;
  const authHeader = req.headers.authorization || "";
  const headerToken = authHeader.match(/^Wikimedia\s+(.+)$/i)?.[1]?.trim();
  if (headerToken) {
    const actor = ((req as any).adminActor as { username?: string | null } | undefined) || null;
    return {
      accessToken: headerToken,
      username: actor?.username || undefined,
    };
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const raw = cookies[WIKI_OAUTH_COOKIE];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8")) as WikiOAuthWriteSession;
    if (!parsed?.accessToken) return null;
    if (parsed.expiresAt && Date.now() >= parsed.expiresAt) return null;
    return parsed;
  } catch {
    return null;
  }
};

const rememberOAuthSessionFromReq = (req: Request): WikiOAuthWriteSession | null => {
  const session = getWikiOAuthSessionFromReq(req);
  if (session) activeOAuthWriteSession = session;
  return session;
};

const getValidActiveOAuthSession = (preferred?: WikiOAuthWriteSession | null): WikiOAuthWriteSession | null => {
  const candidate = preferred || activeOAuthWriteSession;
  if (!candidate?.accessToken) return null;
  if (candidate.expiresAt && Date.now() >= candidate.expiresAt) {
    if (candidate === activeOAuthWriteSession) activeOAuthWriteSession = null;
    return null;
  }
  return candidate;
};

const getAdminClient = (): SupabaseClient => {
  const url = process.env.SUPABASE_URL || "https://rqtlqqmdldpsrtuviedy.supabase.co";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY não configurada no backend.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
};


function rateLimit(req: Request, res: Response, next: NextFunction) {
  const forwarded = req.headers["x-forwarded-for"];
  const ip = (Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0])?.trim() ||
    req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const current = requestWindows.get(ip);
  if (!current || now - current.startedAt >= 60_000) {
    requestWindows.set(ip, { startedAt: now, count: 1 });
    return next();
  }
  if (current.count >= 60) return res.status(429).json({ error: "Limite administrativo atingido. Aguarde um minuto." });
  current.count += 1;
  return next();
}

async function fetchAllMoviesWithEmptyTitles(client: SupabaseClient) {
  const rows: any[] = [];
  const step = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await client
      .from("movies")
      .select("id,wikidataid,title,titlept,originaltitle,type,year")
      .or("title.is.null,title.eq.,titlept.is.null,titlept.eq.,originaltitle.is.null,originaltitle.eq.")
      .order("wikidataid", { ascending: true })
      .range(from, from + step - 1);
    if (error) throw error;
    if (!data || !data.length) break;
    rows.push(...data);
    if (data.length < step) break;
    from += step;
  }
  return rows;
}

async function fetchAllRecoveryQueueRows(client: SupabaseClient) {
  const rows: any[] = [];
  const step = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await client
      .from("wikidata_title_recovery_queue")
      .select("wikidataid,status,attempts,processed_at,original_title,original_language,english_title,portuguese_title,translation_provider,changed_fields,last_error,updated_at")
      .order("wikidataid", { ascending: true })
      .range(from, from + step - 1);
    if (error) throw error;
    if (!data || !data.length) break;
    rows.push(...data);
    if (data.length < step) break;
    from += step;
  }
  return rows;
}

function getMissingTitleFields(movie: any): Array<"title" | "titlept" | "originaltitle"> {
  const missing: Array<"title" | "titlept" | "originaltitle"> = [];
  if (!String(movie?.title || "").trim()) missing.push("title");
  if (!String(movie?.titlept || "").trim()) missing.push("titlept");
  if (!String(movie?.originaltitle || "").trim()) missing.push("originaltitle");
  return missing;
}

function describeIncompleteReason(missingFields: string[], queueRow: any): string {
  const causes: string[] = [];
  if (missingFields.includes("originaltitle")) {
    causes.push(queueRow?.original_title ? "originaltitle não atualizado" : "P1476, labels.mul e artigo Wikipedia ausentes no Wikidata");
  }
  if (missingFields.includes("title")) {
    causes.push(queueRow?.english_title ? "title não atualizado" : "labels.en, labels.mul e artigo Wikipedia em inglês ausentes no Wikidata");
  }
  if (missingFields.includes("titlept")) {
    causes.push(queueRow?.portuguese_title ? "titlept não atualizado" : "labels.pt, artigo ptwiki e tradução indisponíveis");
  }
  return causes.length
    ? `Campos ainda vazios após consulta: ${causes.join("; ")}.`
    : "Consulta concluída sem alterações nos títulos.";
}

function parseWikiMetadataFromChangedFields(changedFields: string[]) {
  let wikipediaSite: string | null = null;
  let wikipediaTitle: string | null = null;
  for (const entry of changedFields) {
    if (entry.startsWith("wiki_site:") && !wikipediaSite) {
      wikipediaSite = entry.slice("wiki_site:".length).trim() || null;
    } else if (entry.startsWith("wiki_title:") && !wikipediaTitle) {
      wikipediaTitle = entry.slice("wiki_title:".length).trim() || null;
    }
  }
  let wikipediaUrl: string | null = null;
  if (wikipediaSite && wikipediaTitle) {
    const lang = wikipediaSite.replace(/wiki$/i, "").replace(/_/g, "-");
    wikipediaUrl = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(wikipediaTitle.replace(/ /g, "_"))}`;
  }
  return {
    usedWikiFallback: changedFields.includes("wiki_sitelink_fallback") || Boolean(wikipediaSite),
    wikipediaSite,
    wikipediaTitle,
    wikipediaUrl,
  };
}

const STATUS_SEVERITY_ORDER: Record<string, number> = {
  failed: 0,
  missing_entity: 1,
  no_title: 2,
  incomplete: 3,
  missing_qid: 4,
  not_queued: 5,
  pending: 6,
  processing: 7,
};

async function getUnresolvedTitleItems(client: SupabaseClient) {
  const [emptyMovies, queueRows] = await Promise.all([
    fetchAllMoviesWithEmptyTitles(client),
    fetchAllRecoveryQueueRows(client),
  ]);

  const queueByQid = new Map<string, any>();
  for (const row of queueRows) {
    const qid = String(row.wikidataid || "").trim().toUpperCase();
    if (qid) queueByQid.set(qid, row);
  }

  const movieByQid = new Map<string, any>();
  const items: any[] = [];

  for (const movie of emptyMovies) {
    const rawQid = String(movie.wikidataid || "").trim().toUpperCase();
    const validQid = /^Q[1-9]\d*$/.test(rawQid);
    if (validQid) movieByQid.set(rawQid, movie);

    const missingFields = getMissingTitleFields(movie);
    const queueRow = validQid ? queueByQid.get(rawQid) : null;

    let queueStatus = "not_queued";
    let reason = "Produção com campo(s) vazio(s) ainda não incluída na fila (clique em Reexaminar campos vazios).";

    if (!rawQid) {
      queueStatus = "missing_qid";
      reason = "Produção no catálogo sem QID do Wikidata cadastrado.";
    } else if (!validQid) {
      queueStatus = "missing_qid";
      reason = `QID inválido no catálogo (${rawQid}).`;
    } else if (queueRow) {
      if (queueRow.status === "failed") {
        queueStatus = "failed";
        reason = queueRow.last_error || "Falha ao consultar ou atualizar após múltiplas tentativas.";
      } else if (queueRow.status === "missing_entity") {
        queueStatus = "missing_entity";
        reason = queueRow.last_error || "Entidade não encontrada no Wikidata ou ausente em public.movies.";
      } else if (queueRow.status === "no_title") {
        queueStatus = "no_title";
        reason = "Entidade no Wikidata não possui P1476, labels (en/pt/mul) nem artigo na Wikipedia.";
      } else if (queueRow.status === "pending") {
        queueStatus = "pending";
        reason = queueRow.last_error
          ? `Aguardando nova tentativa após erro: ${queueRow.last_error}`
          : "Aguardando processamento na fila.";
      } else if (queueRow.status === "processing") {
        queueStatus = "processing";
        reason = "Em processamento no momento.";
      } else if (queueRow.status === "completed") {
        queueStatus = "incomplete";
        reason = describeIncompleteReason(missingFields, queueRow);
      }
    }

    const changedFieldsList: string[] = Array.isArray(queueRow?.changed_fields) ? queueRow.changed_fields : [];
    const wikiMeta = parseWikiMetadataFromChangedFields(changedFieldsList);
    items.push({
      id: String(movie.id || rawQid || Math.random()),
      wikidataid: rawQid,
      validQid,
      year: movie.year ?? null,
      type: String(movie.type || ""),
      title: String(movie.title || ""),
      titlept: String(movie.titlept || ""),
      originaltitle: String(movie.originaltitle || ""),
      missingFields,
      queueStatus,
      attempts: Number(queueRow?.attempts || 0),
      lastError: queueRow?.last_error || null,
      reason,
      wikidataOriginalTitle: queueRow?.original_title || null,
      wikidataOriginalLanguage: queueRow?.original_language || null,
      wikidataEnglishTitle: queueRow?.english_title || null,
      wikidataPortugueseTitle: queueRow?.portuguese_title || null,
      hasP1476OnWikidata: Boolean(queueRow?.original_title),
      usedMulFallback: changedFieldsList.includes("mul_fallback"),
      usedWikiFallback: wikiMeta.usedWikiFallback,
      wikipediaSite: wikiMeta.wikipediaSite,
      wikipediaTitle: wikiMeta.wikipediaTitle,
      wikipediaUrl: wikiMeta.wikipediaUrl,
      p1476AddedToWikidata: changedFieldsList.includes("wikidata:P1476"),
      changedFields: changedFieldsList,
      updatedAt: queueRow?.updated_at || null,
    });
  }

  // Also include queue rows that failed / are missing_entity / no_title / pending-with-error even if not matched in emptyMovies
  for (const queueRow of queueRows) {
    const qid = String(queueRow.wikidataid || "").trim().toUpperCase();
    if (!qid || movieByQid.has(qid)) continue;
    const isUnresolvedStatus =
      queueRow.status === "failed" ||
      queueRow.status === "missing_entity" ||
      queueRow.status === "no_title" ||
      Boolean(queueRow.last_error);
    if (!isUnresolvedStatus) continue;

    let reason = queueRow.last_error || "";
    if (!reason) {
      if (queueRow.status === "missing_entity") reason = "QID não encontrado no Wikidata ou ausente em public.movies.";
      else if (queueRow.status === "no_title") reason = "Entidade no Wikidata não possui P1476, labels (en/pt/mul) nem artigo na Wikipedia.";
      else reason = "Registro na fila sem correção concluída.";
    }

    const changedFieldsList: string[] = Array.isArray(queueRow.changed_fields) ? queueRow.changed_fields : [];
    const wikiMeta = parseWikiMetadataFromChangedFields(changedFieldsList);
    items.push({
      id: qid,
      wikidataid: qid,
      validQid: /^Q[1-9]\d*$/.test(qid),
      year: null,
      type: "",
      title: "",
      titlept: "",
      originaltitle: "",
      missingFields: ["title", "titlept", "originaltitle"],
      queueStatus: queueRow.status,
      attempts: Number(queueRow.attempts || 0),
      lastError: queueRow.last_error || null,
      reason,
      wikidataOriginalTitle: queueRow.original_title || null,
      wikidataOriginalLanguage: queueRow.original_language || null,
      wikidataEnglishTitle: queueRow.english_title || null,
      wikidataPortugueseTitle: queueRow.portuguese_title || null,
      hasP1476OnWikidata: Boolean(queueRow.original_title),
      usedMulFallback: changedFieldsList.includes("mul_fallback"),
      usedWikiFallback: wikiMeta.usedWikiFallback,
      wikipediaSite: wikiMeta.wikipediaSite,
      wikipediaTitle: wikiMeta.wikipediaTitle,
      wikipediaUrl: wikiMeta.wikipediaUrl,
      p1476AddedToWikidata: changedFieldsList.includes("wikidata:P1476"),
      changedFields: changedFieldsList,
      updatedAt: queueRow.updated_at || null,
    });
  }

  items.sort((a, b) => {
    const sevA = STATUS_SEVERITY_ORDER[a.queueStatus] ?? 99;
    const sevB = STATUS_SEVERITY_ORDER[b.queueStatus] ?? 99;
    if (sevA !== sevB) return sevA - sevB;
    return (a.wikidataid || a.title).localeCompare(b.wikidataid || b.title);
  });

  const summary = {
    total: items.length,
    failed: items.filter((i) => i.queueStatus === "failed").length,
    missing_entity: items.filter((i) => i.queueStatus === "missing_entity").length,
    no_title: items.filter((i) => i.queueStatus === "no_title").length,
    incomplete: items.filter((i) => i.queueStatus === "incomplete").length,
    missing_qid: items.filter((i) => i.queueStatus === "missing_qid").length,
    not_queued: items.filter((i) => i.queueStatus === "not_queued").length,
    pending: items.filter((i) => i.queueStatus === "pending" || i.queueStatus === "processing").length,
  };

  return { items, summary };
}

async function getCounts(client: SupabaseClient) {
  const byQid = new Map<string, string>();
  const step = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await client
      .from("wikidata_title_recovery_queue")
      .select("wikidataid,status")
      .order("wikidataid", { ascending: true })
      .range(from, from + step - 1);
    if (error) throw error;
    if (!data || !data.length) break;
    for (const row of data) {
      const qid = String(row.wikidataid || "").trim();
      const status = String(row.status || "");
      if (qid) byQid.set(qid, status);
    }
    if (data.length < step) break;
    from += step;
  }

  const counts: Record<string, number> = {
    pending: 0,
    processing: 0,
    completed: 0,
    no_title: 0,
    missing_entity: 0,
    failed: 0,
    total: byQid.size,
  };
  for (const status of byQid.values()) {
    if (status in counts) counts[status] += 1;
  }
  return counts;
}

async function fetchEntities(qids: string[]): Promise<Record<string, any>> {
  if (!qids.length) return {};
  const params = new URLSearchParams({
    action: "wbgetentities", ids: qids.join("|"), props: "labels|claims|sitelinks",
    format: "json", formatversion: "2", maxlag: "15",
  });
  const response = await fetch(`https://www.wikidata.org/w/api.php?${params}`, {
    headers: { Accept: "application/json",
      "User-Agent": "ClassicFlix/1.0 (https://classicflix.app; mailto:liclopes@gmail.com)" },
    signal: AbortSignal.timeout(30000),
  });
  const payload = await response.json().catch(() => ({})) as any;
  if (!response.ok || payload?.error) {
    const code = String(payload?.error?.code || "").toLowerCase();
    const transient = response.status === 429 || response.status === 503 || code === "maxlag";
    if (!transient && qids.length > 1) {
      // Isolate a malformed/missing QID inside the batch instead of failing all items.
      const combined: Record<string, any> = {};
      for (const singleQid of qids) {
        try {
          const singleEntities = await fetchEntities([singleQid]);
          Object.assign(combined, singleEntities);
        } catch (singleErr: any) {
          if (singleErr?.transient) throw singleErr;
          combined[singleQid] = { missing: true, _fetchError: String(singleErr?.message || singleErr) };
        }
      }
      return combined;
    }
    const error: any = new Error(payload?.error?.info || `Wikidata HTTP ${response.status}`);
    error.transient = transient;
    error.retryAfter = Number(response.headers.get("retry-after") || 0);
    throw error;
  }
  return payload.entities || {};
}

function resolveEntityFromResponse(entities: Record<string, any>, normalizedQid: string) {
  if (entities[normalizedQid]) return entities[normalizedQid];
  for (const candidate of Object.values(entities)) {
    if (!candidate || typeof candidate !== "object") continue;
    const redirectedFrom = String(candidate?.redirects?.from || "").trim().toUpperCase();
    if (redirectedFrom && redirectedFrom === normalizedQid) return candidate;
  }
  return undefined;
}

function isTransientError(error: any, message: string): boolean {
  return Boolean(error?.transient) || /429|503|maxlag|timeout|fetch failed|econnreset|etimedout/i.test(message);
}

function selectOriginalTitle(claims: any): { text: string; language: string } {
  const claimsList = Array.isArray(claims?.P1476) ? claims.P1476 : [];
  const valid = claimsList.map((claim: any) => ({
    rank: claim?.rank || "normal",
    value: claim?.mainsnak?.datavalue?.value,
  })).filter((item: any) => item.value && typeof item.value.text === "string" &&
    item.value.text.trim() && typeof item.value.language === "string");
  const preferred = valid.filter((item: any) => item.rank === "preferred");
  const chosen = (preferred.length ? preferred : valid)[0];
  return chosen ? { text: chosen.value.text.trim(), language: chosen.value.language } :
    { text: "", language: "" };
}

function extractOriginalLanguageCodes(claims: any): string[] {
  const p364List = Array.isArray(claims?.P364) ? claims.P364 : [];
  const mappedCodes: string[] = [];
  for (const claim of p364List) {
    const langQid = String(claim?.mainsnak?.datavalue?.value?.id || "").trim().toUpperCase();
    const mapped = LANGUAGE_QID_TO_WIKIMEDIA[langQid];
    if (mapped && !mappedCodes.includes(mapped)) mappedCodes.push(mapped);
  }
  return mappedCodes;
}

function inferP1476Language(claims: any): string {
  const mappedCodes = extractOriginalLanguageCodes(claims);
  if (mappedCodes.length === 1) return mappedCodes[0];
  return "mul";
}

const NON_WIKIPEDIA_SITES = new Set([
  "commonswiki",
  "wikidatawiki",
  "specieswiki",
  "metawiki",
  "mediawikiwiki",
  "incubatorwiki",
  "foundationwiki",
  "outreachwiki",
  "wikimaniawiki",
  "sourceswiki",
  "testwiki",
  "test2wiki",
]);

const PREFERRED_WIKI_SITES = [
  "enwiki",
  "ptwiki",
  "frwiki",
  "itwiki",
  "eswiki",
  "dewiki",
  "ruwiki",
  "jawiki",
  "plwiki",
  "nlwiki",
  "svwiki",
  "ukwiki",
  "zhwiki",
  "kowiki",
];

function cleanWikipediaArticleTitle(rawTitle: string): string {
  const title = String(rawTitle || "").trim();
  if (!title) return "";
  const stripped = title
    .replace(
      /\s*\((?:\d{4}(?:\s+(?:film|filme|pel[ií]cula|фильм))?|(?:film|filme|pel[ií]cula|фильм|мультфильм|телесериал|мини-сериал|сериал|television film|tv film|tv movie|tv series|miniseries|miniss[eé]rie|short film|curta-metragem|documentary(?: film)?|document[aá]rio|telenovela|anime|animated film)(?:(?:\s*(?:de|,)\s*|\s+)\d{4})?)\)\s*$/iu,
      ""
    )
    .trim();
  return stripped || title;
}

type WikipediaSitelinkEntry = {
  site: string;
  lang: string;
  rawTitle: string;
  cleanTitle: string;
  url: string;
};

function extractWikipediaSitelinkFallback(entity: any): {
  originalSite: string;
  originalLang: string;
  originalRawTitle: string;
  originalCleanTitle: string;
  originalUrl: string;
  enCleanTitle: string;
  ptCleanTitle: string;
  matchedOriginalLanguage: boolean;
} {
  const sitelinks = entity?.sitelinks && typeof entity.sitelinks === "object" ? entity.sitelinks : {};
  const entries = new Map<string, WikipediaSitelinkEntry>();

  for (const [rawKey, rawVal] of Object.entries(sitelinks)) {
    const site = String((rawVal as any)?.site || rawKey || "").trim().toLowerCase();
    const rawTitle = String((rawVal as any)?.title || "").trim();
    if (!rawTitle || !/^[a-z0-9_-]+wiki$/i.test(site) || NON_WIKIPEDIA_SITES.has(site)) continue;
    const langCode = site.replace(/wiki$/i, "").replace(/_/g, "-");
    const cleanTitle = cleanWikipediaArticleTitle(rawTitle);
    const url = `https://${langCode}.wikipedia.org/wiki/${encodeURIComponent(rawTitle.replace(/ /g, "_"))}`;
    entries.set(site, { site, lang: langCode, rawTitle, cleanTitle, url });
  }

  const enEntry = entries.get("enwiki");
  const ptEntry = entries.get("ptwiki");
  const preferredLangs = extractOriginalLanguageCodes(entity?.claims || {});

  let chosen: WikipediaSitelinkEntry | undefined;
  let matchedOriginalLanguage = false;

  for (const langCode of preferredLangs) {
    const candidateSite = `${langCode.replace(/-/g, "_")}wiki`;
    const found = entries.get(candidateSite);
    if (found) {
      chosen = found;
      matchedOriginalLanguage = true;
      break;
    }
  }

  if (!chosen) {
    for (const site of PREFERRED_WIKI_SITES) {
      const found = entries.get(site);
      if (found) {
        chosen = found;
        break;
      }
    }
  }

  if (!chosen) {
    chosen = entries.values().next().value;
  }

  return {
    originalSite: chosen?.site || "",
    originalLang: chosen?.lang || "",
    originalRawTitle: chosen?.rawTitle || "",
    originalCleanTitle: chosen?.cleanTitle || "",
    originalUrl: chosen?.url || "",
    enCleanTitle: enEntry?.cleanTitle || "",
    ptCleanTitle: ptEntry?.cleanTitle || "",
    matchedOriginalLanguage,
  };
}

async function addP1476ViaOAuth(
  qid: string,
  text: string,
  language: string,
  accessToken: string,
  summary: string
) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": "ClassicFlix/1.0 (https://classicflix.app; mailto:liclopes@gmail.com)",
  };
  const tokenRes = await fetch("https://www.wikidata.org/w/api.php?action=query&meta=tokens&format=json", {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  const tokenJson = (await tokenRes.json().catch(() => ({}))) as any;
  const csrfToken = tokenJson?.query?.tokens?.csrftoken;
  if (!tokenRes.ok || tokenJson?.error || !csrfToken) {
    const err: any = new Error(
      tokenJson?.error?.info ||
        "Sessão OAuth da Wikipedia inválida ou expirada para gravar P1476 no Wikidata."
    );
    err.transient = tokenRes.status === 429 || tokenRes.status === 503;
    err.oauthExpired = true;
    throw err;
  }

  const form = new URLSearchParams({
    action: "wbcreateclaim",
    format: "json",
    entity: qid,
    property: "P1476",
    snaktype: "value",
    value: JSON.stringify({ text, language }),
    summary,
    token: csrfToken,
    maxlag: "10",
  });

  const editRes = await fetch("https://www.wikidata.org/w/api.php", {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(25000),
  });
  const editJson = (await editRes.json().catch(() => ({}))) as any;
  const errCode = String(editJson?.error?.code || "").toLowerCase();
  if (!editRes.ok || editJson?.error || !editJson?.claim?.id) {
    const err: any = new Error(
      editJson?.error?.info || `Falha ao adicionar P1476 via OAuth Wikidata (HTTP ${editRes.status}).`
    );
    err.transient = editRes.status === 429 || editRes.status === 503 || errCode === "maxlag";
    throw err;
  }
  return editJson.claim;
}

async function addP1476ViaBot(qid: string, text: string, language: string, summary: string) {
  const wbEdit = getWbEdit();
  try {
    const result = await wbEdit.claim.create({
      id: qid,
      property: "P1476",
      value: { text, language },
      summary,
    });
    return result?.claim || result;
  } catch (err: any) {
    const code = String(err?.body?.error?.code || err?.code || "").toLowerCase();
    const status = Number(err?.statusCode || err?.status || 0);
    const info = err?.body?.error?.info || err?.message || String(err);
    const wrapped: any = new Error(`Wikidata Bot P1476: ${info}`);
    wrapped.transient = status === 429 || status === 503 || code === "maxlag";
    throw wrapped;
  }
}

async function addP1476ToWikidata(
  qid: string,
  rawText: string,
  language: string,
  options?: { oauthSession?: WikiOAuthWriteSession | null; verifyBeforeWrite?: boolean; sourceLabel?: string }
): Promise<{ status: "added" | "already_exists" | "no_credentials" | "invalid_value"; error?: string }> {
  const text = String(rawText || "").trim();
  if (!text || text.length > 400 || /^Q\d+$/i.test(text)) {
    return { status: "invalid_value", error: "Texto inválido para gravação de P1476 no Wikidata." };
  }

  const oauthSession = getValidActiveOAuthSession(options?.oauthSession);
  const botAvailable = hasWikidataBotCredentials();
  if (!oauthSession && !botAvailable) {
    return { status: "no_credentials" };
  }

  if (options?.verifyBeforeWrite) {
    const liveEntities = await fetchEntities([qid]);
    const liveEntity = resolveEntityFromResponse(liveEntities, qid);
    if (!liveEntity || liveEntity.missing !== undefined) {
      return { status: "invalid_value", error: `Entidade ${qid} não encontrada no Wikidata.` };
    }
    const existing = selectOriginalTitle(liveEntity.claims || {});
    if (existing.text) {
      return { status: "already_exists" };
    }
  }

  const canonicalLang = language || "mul";
  const sourceLabel = options?.sourceLabel || "default for all languages label (mul)";
  const summaryUser = oauthSession?.username
    ? `Add title (P1476) from ${sourceLabel} by [[User:${oauthSession.username}|${oauthSession.username}]] via ClassicFlix`
    : `Add title (P1476) from ${sourceLabel} via ClassicFlix`;

  if (oauthSession) {
    try {
      await addP1476ViaOAuth(qid, text, canonicalLang, oauthSession.accessToken, summaryUser);
      await sleep(800);
      return { status: "added" };
    } catch (oauthErr: any) {
      if (oauthErr?.oauthExpired && oauthSession === activeOAuthWriteSession) {
        activeOAuthWriteSession = null;
      }
      if (!botAvailable) {
        return { status: "invalid_value", error: String(oauthErr?.message || oauthErr).slice(0, 600) };
      }
      // Fallback to configured Wikidata bot credentials if OAuth failed/expired
    }
  }

  if (botAvailable) {
    try {
      await addP1476ViaBot(
        qid,
        text,
        canonicalLang,
        `Add title (P1476) from ${sourceLabel} via ClassicFlix Bot`
      );
      await sleep(800);
      return { status: "added" };
    } catch (botErr: any) {
      return { status: "invalid_value", error: String(botErr?.message || botErr).slice(0, 600) };
    }
  }

  return { status: "no_credentials" };
}

async function processSingleItem(
  client: SupabaseClient,
  item: QueueItem,
  entity: any,
  oauthSession?: WikiOAuthWriteSession | null
) {
  const rawQid = item.wikidataid;
  const normalizedQid = rawQid.trim().toUpperCase();
  const canonicalQid = String(entity?.id || normalizedQid).trim().toUpperCase();
  const now = new Date().toISOString();

  if (!entity || entity.missing !== undefined) {
    const fetchErr = typeof entity?._fetchError === "string" ? ` (${entity._fetchError})` : "";
    await client.from("wikidata_title_recovery_queue").update({
      status: "missing_entity", processed_at: now, locked_at: null,
      last_error: `Entidade não encontrada no Wikidata${fetchErr}.`, updated_at: now,
    }).eq("wikidataid", rawQid);
    return;
  }

  const original = selectOriginalTitle(entity.claims || {});
  const mulLabel = String(entity.labels?.mul?.value || "").trim();
  const englishLabel = String(entity.labels?.en?.value || "").trim();
  const portugueseLabel = String(entity.labels?.pt?.value || "").trim();
  const wikiInfo = extractWikipediaSitelinkFallback(entity);

  const effectiveOriginalTitle = original.text || mulLabel || wikiInfo.originalCleanTitle;
  const inferredLanguage =
    original.language ||
    (mulLabel ? inferP1476Language(entity.claims || {}) : (wikiInfo.originalLang || inferP1476Language(entity.claims || {})));

  const { data: matchedMovies, error: movieError } = await client
    .from("movies")
    .select("id,wikidataid,title,titlept,originaltitle")
    .eq("wikidataid", rawQid);
  if (movieError) throw movieError;

  if (!matchedMovies || matchedMovies.length === 0) {
    await client.from("wikidata_title_recovery_queue").update({
      status: "missing_entity", processed_at: now, locked_at: null,
      last_error: "QID não possui registro correspondente em public.movies.", updated_at: now,
    }).eq("wikidataid", rawQid);
    return;
  }

  const needsTitle = matchedMovies.some((m) => !String(m.title || "").trim());
  const needsTitlePt = matchedMovies.some((m) => !String(m.titlept || "").trim());

  let effectiveEnglishTitle = englishLabel || mulLabel || wikiInfo.enCleanTitle;
  let translationProvider = "";
  let translationError = "";

  if (!effectiveEnglishTitle && needsTitle && effectiveOriginalTitle) {
    if (inferredLanguage === "en") {
      effectiveEnglishTitle = effectiveOriginalTitle;
    } else {
      try {
        const translatedEn = await translateTextNode(
          effectiveOriginalTitle,
          inferredLanguage && inferredLanguage !== "mul" ? inferredLanguage : "auto",
          "en"
        );
        effectiveEnglishTitle = translatedEn.translatedText;
        if (!translationProvider) translationProvider = translatedEn.provider;
      } catch (err: any) {
        translationError = String(err?.message || err).slice(0, 600);
      }
    }
  }

  let titlePt = portugueseLabel || wikiInfo.ptCleanTitle;

  if (!titlePt && needsTitlePt) {
    const englishOrWikiSource = englishLabel || wikiInfo.enCleanTitle || effectiveEnglishTitle;
    const sourceText = englishOrWikiSource || effectiveOriginalTitle;
    const sourceLanguage = (englishLabel || wikiInfo.enCleanTitle || (effectiveEnglishTitle && effectiveEnglishTitle !== effectiveOriginalTitle))
      ? "en"
      : (original.language && original.language !== "mul"
        ? original.language
        : (inferredLanguage !== "mul" ? inferredLanguage : "auto"));
    if (sourceText) {
      try {
        const translated = await translateTextNode(sourceText, sourceLanguage, "pt");
        titlePt = translated.translatedText;
        translationProvider = translated.provider;
      } catch (err: any) {
        translationError = String(err?.message || err).slice(0, 600);
      }
    }
  }

  const changedSet = new Set<string>();
  for (const movie of matchedMovies) {
    const patch: Record<string, unknown> = {};
    if (!String(movie.originaltitle || "").trim() && effectiveOriginalTitle) {
      patch.originaltitle = effectiveOriginalTitle;
      changedSet.add("originaltitle");
    }
    if (!String(movie.title || "").trim() && effectiveEnglishTitle) {
      patch.title = effectiveEnglishTitle;
      changedSet.add("title");
    }
    if (!String(movie.titlept || "").trim() && titlePt) {
      patch.titlept = titlePt;
      changedSet.add("titlept");
    }
    if (Object.keys(patch).length) {
      const { error } = await client.from("movies").update(patch).eq("id", movie.id);
      if (error) throw error;
    }
  }

  // Record Wikipedia sitelink metadata whenever available for admin auditability
  if (wikiInfo.originalSite && wikiInfo.originalRawTitle) {
    changedSet.add(`wiki_site:${wikiInfo.originalSite}`);
    changedSet.add(`wiki_title:${wikiInfo.originalRawTitle}`);
  }

  // If Wikidata is missing Property:P1476 and has a 'mul' label or a Wikipedia sitelink, add P1476 on Wikidata when credentials are active.
  let p1476Added = false;
  let wikidataWriteError = "";
  const fallbackP1476Text = mulLabel || wikiInfo.originalCleanTitle;
  const fallbackSourceLabel = mulLabel
    ? "default for all languages label (mul)"
    : `Wikipedia sitelink (${wikiInfo.originalSite})`;

  if (!original.text && fallbackP1476Text) {
    if (mulLabel) {
      changedSet.add("mul_fallback");
    } else {
      changedSet.add("wiki_sitelink_fallback");
    }
    const writeRes = await addP1476ToWikidata(canonicalQid, fallbackP1476Text, inferredLanguage, {
      oauthSession,
      verifyBeforeWrite: false,
      sourceLabel: fallbackSourceLabel,
    });
    if (writeRes.status === "added" || writeRes.status === "already_exists") {
      p1476Added = true;
      if (writeRes.status === "added") changedSet.add("wikidata:P1476");
    } else if (writeRes.error) {
      wikidataWriteError = writeRes.error;
    }
  }

  const changed = Array.from(changedSet);
  const hasAnySource = Boolean(
    original.text ||
      mulLabel ||
      englishLabel ||
      portugueseLabel ||
      wikiInfo.originalCleanTitle ||
      wikiInfo.enCleanTitle ||
      wikiInfo.ptCleanTitle
  );
  const recordedOriginalTitle = original.text || (p1476Added ? fallbackP1476Text : "");
  const recordedOriginalLang =
    original.language ||
    (p1476Added
      ? inferredLanguage
      : (mulLabel ? "mul" : wikiInfo.originalLang || ""));

  if (translationError && needsTitlePt && !titlePt) {
    const transient = isTransientError(null, translationError);
    const maxAllowed = transient ? MAX_TRANSIENT_ATTEMPTS : MAX_ATTEMPTS;
    const retry = item.attempts < maxAllowed;
    const delayMs = transient ? 20_000 : 10_000;
    await client.from("wikidata_title_recovery_queue").update({
      status: retry ? "pending" : "failed",
      next_retry_at: retry ? new Date(Date.now() + delayMs).toISOString() : now,
      processed_at: retry ? null : now,
      locked_at: null,
      original_title: recordedOriginalTitle || null,
      original_language: recordedOriginalLang || null,
      english_title: effectiveEnglishTitle || null,
      portuguese_title: (portugueseLabel || wikiInfo.ptCleanTitle) || null,
      translation_provider: translationProvider || null,
      changed_fields: changed,
      last_error: `Falha ao traduzir para PT-BR: ${translationError}`,
      updated_at: now,
    }).eq("wikidataid", rawQid);
    if (transient) await sleep(600);
    return;
  }

  await client.from("wikidata_title_recovery_queue").update({
    status: hasAnySource ? "completed" : "no_title",
    processed_at: now, locked_at: null,
    original_title: recordedOriginalTitle || null,
    original_language: recordedOriginalLang || null,
    english_title: effectiveEnglishTitle || null,
    portuguese_title: (portugueseLabel || wikiInfo.ptCleanTitle || titlePt) || null,
    translation_provider: translationProvider || null, changed_fields: changed,
    last_error: wikidataWriteError ? `P1476 não gravado no Wikidata: ${wikidataWriteError}` : null,
    updated_at: now,
  }).eq("wikidataid", rawQid);
}

async function processBatch(
  client: SupabaseClient,
  items: QueueItem[],
  oauthSession?: WikiOAuthWriteSession | null
) {
  const validItems: Array<{ item: QueueItem; normalizedQid: string }> = [];
  const now = new Date().toISOString();

  for (const item of items) {
    const normalizedQid = String(item.wikidataid || "").trim().toUpperCase();
    if (!/^Q[1-9]\d*$/.test(normalizedQid)) {
      await client.from("wikidata_title_recovery_queue").update({
        status: "missing_entity", processed_at: now, locked_at: null,
        last_error: `QID inválido no catálogo (${item.wikidataid}).`, updated_at: now,
      }).eq("wikidataid", item.wikidataid);
      continue;
    }
    validItems.push({ item, normalizedQid });
  }

  if (!validItems.length) return;

  const uniqueQids = Array.from(new Set(validItems.map((entry) => entry.normalizedQid)));
  const entities = await fetchEntities(uniqueQids);

  for (const { item, normalizedQid } of validItems) {
    try {
      const entity = resolveEntityFromResponse(entities, normalizedQid);
      await processSingleItem(client, item, entity, oauthSession);
    } catch (error: any) {
      const message = String(error?.message || error).slice(0, 1000);
      const transient = isTransientError(error, message);
      const maxAllowed = transient ? MAX_TRANSIENT_ATTEMPTS : MAX_ATTEMPTS;
      const retry = item.attempts < maxAllowed;
      const delayMs = transient ? 20_000 : 10_000;
      await client.from("wikidata_title_recovery_queue").update({
        status: retry ? "pending" : "failed",
        next_retry_at: retry ? new Date(Date.now() + delayMs).toISOString() : new Date().toISOString(),
        processed_at: retry ? null : new Date().toISOString(),
        locked_at: null,
        last_error: message,
        updated_at: new Date().toISOString(),
      }).eq("wikidataid", item.wikidataid);
    }
  }
}

async function runWorker(client: SupabaseClient) {
  while (true) {
    const { data: job, error: jobError } = await client.from("wikidata_title_recovery_jobs")
      .select("*").eq("job_key", JOB_KEY).maybeSingle();
    if (jobError) throw jobError;
    if (!job || job.paused || pauseRequested) return;

    const { data: claimed, error: claimError } = await client.rpc(
      "claim_wikidata_title_recovery_batch", { p_limit: BATCH_SIZE });
    if (claimError) throw claimError;
    const items = (claimed || []) as QueueItem[];
    if (!items.length) {
      const counts = await getCounts(client);
      if (counts.pending > 0) { await sleep(2500); continue; }
      if (counts.processing > 0) {
        // Reclaim orphaned processing locks if no batch is running in this worker.
        const staleCutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
        await client.from("wikidata_title_recovery_queue").update({
          status: "pending", locked_at: null, next_retry_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq("status", "processing").lt("locked_at", staleCutoff);
        await sleep(2500);
        continue;
      }
      await client.from("wikidata_title_recovery_jobs").update({
        status: counts.failed ? "completed_with_errors" : "completed",
        paused: false, finished_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).eq("job_key", JOB_KEY);
      return;
    }

    try {
      await processBatch(client, items, getValidActiveOAuthSession());
    } catch (error: any) {
      const message = String(error?.message || error).slice(0, 1000);
      const transient = isTransientError(error, message);
      const delay = Math.min(300_000, Math.max(Number(error?.retryAfter) || 0, transient ? 20 : 10) * 1000);
      const maxAllowed = transient ? MAX_TRANSIENT_ATTEMPTS : MAX_ATTEMPTS;
      for (const item of items) {
        const retry = item.attempts < maxAllowed;
        await client.from("wikidata_title_recovery_queue").update({
          status: retry ? "pending" : "failed",
          next_retry_at: new Date(Date.now() + delay).toISOString(),
          processed_at: retry ? null : new Date().toISOString(),
          locked_at: null, last_error: message, updated_at: new Date().toISOString(),
        }).eq("wikidataid", item.wikidataid);
      }
      if (transient) await sleep(delay);
    }
    await sleep(BATCH_DELAY_MS);
  }
}

function ensureWorker(client: SupabaseClient) {
  if (workerPromise) return;
  pauseRequested = false;
  workerPromise = runWorker(client).catch(async (error) => {
    console.error("[Wikidata title recovery] Worker stopped:", error);
    await client.from("wikidata_title_recovery_jobs").update({
      status: "error", last_error: String(error?.message || error).slice(0, 1000),
      updated_at: new Date().toISOString(),
    }).eq("job_key", JOB_KEY);
  }).finally(() => { workerPromise = null; });
}

async function fetchCandidateQidsForP1476Sync(client: SupabaseClient): Promise<string[]> {
  const orderedQids: string[] = [];
  const seen = new Set<string>();
  const step = 1000;

  // 1. Prioritize queue items that do not have P1476 recorded yet
  let from = 0;
  while (true) {
    const { data, error } = await client
      .from("wikidata_title_recovery_queue")
      .select("wikidataid,original_title,changed_fields")
      .order("wikidataid", { ascending: true })
      .range(from, from + step - 1);
    if (error) throw error;
    if (!data || !data.length) break;
    for (const row of data) {
      const qid = String(row.wikidataid || "").trim().toUpperCase();
      if (!/^Q[1-9]\d*$/.test(qid) || seen.has(qid)) continue;
      if (!row.original_title) {
        seen.add(qid);
        orderedQids.push(qid);
      } else {
        seen.add(qid);
      }
    }
    if (data.length < step) break;
    from += step;
  }

  // 2. Also include any remaining movies with valid QIDs not already skipped with original_title present
  from = 0;
  while (true) {
    const { data, error } = await client
      .from("movies")
      .select("wikidataid")
      .not("wikidataid", "is", null)
      .order("wikidataid", { ascending: true })
      .range(from, from + step - 1);
    if (error) throw error;
    if (!data || !data.length) break;
    for (const row of data) {
      const qid = String(row.wikidataid || "").trim().toUpperCase();
      if (!/^Q[1-9]\d*$/.test(qid) || seen.has(qid)) continue;
      seen.add(qid);
      orderedQids.push(qid);
    }
    if (data.length < step) break;
    from += step;
  }

  return orderedQids;
}

async function syncSingleP1476FromFallback(
  client: SupabaseClient,
  qid: string,
  entity: any,
  oauthSession?: WikiOAuthWriteSession | null
): Promise<{
  action: "added" | "already_exists" | "no_mul" | "missing_entity" | "error";
  sourceKind?: "mul" | "wikipedia";
  updatedMovie: boolean;
  message: string;
}> {
  if (!entity || entity.missing !== undefined) {
    return { action: "missing_entity", updatedMovie: false, message: `Entidade ${qid} não encontrada no Wikidata.` };
  }
  const canonicalQid = String(entity.id || qid).trim().toUpperCase();
  const original = selectOriginalTitle(entity.claims || {});
  const mulLabel = String(entity.labels?.mul?.value || "").trim();
  const englishLabel = String(entity.labels?.en?.value || "").trim();
  const portugueseLabel = String(entity.labels?.pt?.value || "").trim();
  const wikiInfo = extractWikipediaSitelinkFallback(entity);
  const inferredLang =
    original.language ||
    (mulLabel ? inferP1476Language(entity.claims || {}) : (wikiInfo.originalLang || inferP1476Language(entity.claims || {})));

  let updatedMovie = false;
  const effectiveOriginal = original.text || mulLabel || wikiInfo.originalCleanTitle;
  let effectiveEnglish = englishLabel || mulLabel || wikiInfo.enCleanTitle;
  let effectivePortuguese = portugueseLabel || wikiInfo.ptCleanTitle;

  if (effectiveOriginal || effectiveEnglish || effectivePortuguese) {
    const { data: movies } = await client
      .from("movies")
      .select("id,title,titlept,originaltitle")
      .ilike("wikidataid", qid);
    const needsEn = (movies || []).some((m) => !String(m.title || "").trim());
    const needsPt = (movies || []).some((m) => !String(m.titlept || "").trim());
    if (!effectiveEnglish && needsEn && effectiveOriginal) {
      if (inferredLang === "en") {
        effectiveEnglish = effectiveOriginal;
      } else {
        try {
          const translatedEn = await translateTextNode(
            effectiveOriginal,
            inferredLang && inferredLang !== "mul" ? inferredLang : "auto",
            "en"
          );
          effectiveEnglish = translatedEn.translatedText;
        } catch {
          // keep empty if translation fails
        }
      }
    }
    if (!effectivePortuguese && needsPt && (effectiveEnglish || effectiveOriginal)) {
      try {
        const translatedPt = await translateTextNode(
          effectiveEnglish || effectiveOriginal,
          effectiveEnglish ? "en" : (inferredLang && inferredLang !== "mul" ? inferredLang : "auto"),
          "pt"
        );
        effectivePortuguese = translatedPt.translatedText;
      } catch {
        // keep empty if translation fails
      }
    }
    for (const m of movies || []) {
      const patch: Record<string, unknown> = {};
      if (!String(m.originaltitle || "").trim() && effectiveOriginal) patch.originaltitle = effectiveOriginal;
      if (!String(m.title || "").trim() && effectiveEnglish) patch.title = effectiveEnglish;
      if (!String(m.titlept || "").trim() && effectivePortuguese) patch.titlept = effectivePortuguese;
      if (Object.keys(patch).length) {
        await client.from("movies").update(patch).eq("id", m.id);
        updatedMovie = true;
      }
    }
  }

  if (original.text) {
    return {
      action: "already_exists",
      updatedMovie,
      message: `${qid} já possui Property:P1476 no Wikidata ("${original.text}").`,
    };
  }

  const candidateText = mulLabel || wikiInfo.originalCleanTitle;
  const sourceKind: "mul" | "wikipedia" = mulLabel ? "mul" : "wikipedia";
  if (!candidateText) {
    return {
      action: "no_mul",
      updatedMovie,
      message: `${qid} não possui rótulo padrão "mul" nem artigo na Wikipedia no Wikidata.`,
    };
  }

  const sourceLabel = mulLabel
    ? "default for all languages label (mul)"
    : `Wikipedia sitelink (${wikiInfo.originalSite})`;
  const writeRes = await addP1476ToWikidata(canonicalQid, candidateText, inferredLang, {
    oauthSession,
    verifyBeforeWrite: false,
    sourceLabel,
  });

  if (writeRes.status === "no_credentials") {
    return {
      action: "error",
      updatedMovie,
      message: "Credenciais Wikidata não configuradas (configure WIKIDATA_BOT_USER/WIKIDATA_BOT_PASS ou conecte via OAuth Wikipedia).",
    };
  }
  if (writeRes.status === "invalid_value") {
    return {
      action: "error",
      updatedMovie,
      message: writeRes.error || `Não foi possível gravar P1476 em ${qid}.`,
    };
  }

  const now = new Date().toISOString();
  const { data: existingQueue } = await client
    .from("wikidata_title_recovery_queue")
    .select("changed_fields")
    .eq("wikidataid", qid)
    .maybeSingle();
  const prevChanged = Array.isArray(existingQueue?.changed_fields) ? existingQueue.changed_fields : [];
  const nextChanged = Array.from(
    new Set([
      ...prevChanged,
      ...(mulLabel ? ["mul_fallback"] : ["wiki_sitelink_fallback"]),
      ...(wikiInfo.originalSite && wikiInfo.originalRawTitle
        ? [`wiki_site:${wikiInfo.originalSite}`, `wiki_title:${wikiInfo.originalRawTitle}`]
        : []),
      ...(writeRes.status === "added" ? ["wikidata:P1476"] : []),
    ])
  );

  await client.from("wikidata_title_recovery_queue").upsert({
    wikidataid: qid,
    status: "completed",
    processed_at: now,
    locked_at: null,
    original_title: candidateText,
    original_language: inferredLang,
    english_title: effectiveEnglish || null,
    portuguese_title: effectivePortuguese || null,
    changed_fields: nextChanged,
    last_error: null,
    updated_at: now,
  }, { onConflict: "wikidataid" });

  return {
    action: writeRes.status === "added" ? "added" : "already_exists",
    sourceKind,
    updatedMovie,
    message:
      writeRes.status === "added"
        ? `Property:P1476 adicionada em ${canonicalQid} via ${mulLabel ? "labels.mul" : wikiInfo.originalSite} com "${candidateText}" (${inferredLang}).`
        : `${canonicalQid} já possuía Property:P1476 no Wikidata.`,
  };
}

function startBulkP1476Sync(client: SupabaseClient, oauthSession?: WikiOAuthWriteSession | null) {
  if (p1476SyncPromise) return;
  p1476SyncState.running = true;
  p1476SyncState.cancelRequested = false;
  p1476SyncState.total = 0;
  p1476SyncState.checked = 0;
  p1476SyncState.added = 0;
  p1476SyncState.addedFromWiki = 0;
  p1476SyncState.alreadyHadP1476 = 0;
  p1476SyncState.noMulLabel = 0;
  p1476SyncState.updatedMovies = 0;
  p1476SyncState.errors = 0;
  p1476SyncState.startedAt = new Date().toISOString();
  p1476SyncState.finishedAt = null;
  p1476SyncState.lastError = null;
  p1476SyncState.lastMessage = "Localizando produções sem P1476 registrado...";

  p1476SyncPromise = (async () => {
    const qids = await fetchCandidateQidsForP1476Sync(client);
    p1476SyncState.total = qids.length;
    if (!qids.length) {
      p1476SyncState.lastMessage = "Nenhuma produção candidata encontrada para verificar P1476.";
      return;
    }

    const chunkSize = 40;
    for (let i = 0; i < qids.length; i += chunkSize) {
      if (p1476SyncState.cancelRequested) {
        p1476SyncState.lastMessage = "Sincronização de P1476 interrompida pelo administrador.";
        break;
      }
      const chunk = qids.slice(i, i + chunkSize);
      let entities: Record<string, any> = {};
      try {
        entities = await fetchEntities(chunk);
      } catch (err: any) {
        p1476SyncState.errors += chunk.length;
        p1476SyncState.checked += chunk.length;
        p1476SyncState.lastError = String(err?.message || err).slice(0, 400);
        await sleep(isTransientError(err, p1476SyncState.lastError) ? 10_000 : 2000);
        continue;
      }

      for (const qid of chunk) {
        if (p1476SyncState.cancelRequested) break;
        const entity = resolveEntityFromResponse(entities, qid);
        const result = await syncSingleP1476FromFallback(client, qid, entity, oauthSession);
        p1476SyncState.checked += 1;
        if (result.updatedMovie) p1476SyncState.updatedMovies += 1;
        if (result.action === "added") {
          p1476SyncState.added += 1;
          if (result.sourceKind === "wikipedia") p1476SyncState.addedFromWiki += 1;
          p1476SyncState.lastMessage = result.message;
        } else if (result.action === "already_exists") {
          p1476SyncState.alreadyHadP1476 += 1;
        } else if (result.action === "no_mul" || result.action === "missing_entity") {
          p1476SyncState.noMulLabel += 1;
        } else {
          p1476SyncState.errors += 1;
          p1476SyncState.lastError = result.message;
        }
      }

      await sleep(700);
    }

    if (!p1476SyncState.cancelRequested) {
      p1476SyncState.lastMessage = `Sincronização P1476 finalizada: ${p1476SyncState.added} adicionada(s) (${p1476SyncState.addedFromWiki} via Wikipedia), ${p1476SyncState.alreadyHadP1476} já possuíam P1476, ${p1476SyncState.errors} erro(s).`;
    }
  })()
    .catch((err: any) => {
      p1476SyncState.lastError = String(err?.message || err).slice(0, 600);
      p1476SyncState.lastMessage = "Falha durante a sincronização de P1476 no Wikidata.";
    })
    .finally(() => {
      p1476SyncState.running = false;
      p1476SyncState.finishedAt = new Date().toISOString();
      p1476SyncPromise = null;
    });
}

export function createWikidataTitleRecoveryRouter() {
  const router = express.Router();
  router.use(rateLimit, verifyClassicFlixAdmin);

  router.get("/status", async (req, res) => {
    try {
      const oauthSession = rememberOAuthSessionFromReq(req) || getValidActiveOAuthSession();
      const client = getAdminClient();
      const [{ data: job, error }, counts] = await Promise.all([
        client.from("wikidata_title_recovery_jobs").select("*").eq("job_key", JOB_KEY).maybeSingle(),
        getCounts(client),
      ]);
      if (error) throw error;
      if (job?.status === "running" && !job.paused) {
        // Recover claims left processing by a runtime restart or terminated worker.
        await client.from("wikidata_title_recovery_queue").update({
          status: "pending", locked_at: null, next_retry_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq("status", "processing").lt("locked_at", new Date(Date.now() - 5 * 60 * 1000).toISOString());
        ensureWorker(client);
      }
      return res.json({
        job: job || null,
        counts,
        wikidataWrite: {
          botConfigured: hasWikidataBotCredentials(),
          oauthAuthenticated: Boolean(oauthSession),
          oauthUsername: oauthSession?.username || null,
          canWriteP1476: hasWikidataBotCredentials() || Boolean(oauthSession),
        },
        p1476Sync: { ...p1476SyncState },
      });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível consultar o processamento." });
    }
  });

  router.get("/unresolved", async (req, res) => {
    try {
      const client = getAdminClient();
      const { items, summary } = await getUnresolvedTitleItems(client);

      const statusFilter = typeof req.query.status === "string" ? req.query.status.trim() : "all";
      const search = typeof req.query.q === "string" ? req.query.q.trim().toLocaleLowerCase() : "";

      const filtered = items.filter((item) => {
        if (statusFilter !== "all" && item.queueStatus !== statusFilter) return false;
        if (!search) return true;
        return (
          item.wikidataid.toLocaleLowerCase().includes(search) ||
          item.title.toLocaleLowerCase().includes(search) ||
          item.titlept.toLocaleLowerCase().includes(search) ||
          item.originaltitle.toLocaleLowerCase().includes(search) ||
          item.reason.toLocaleLowerCase().includes(search) ||
          (item.lastError || "").toLocaleLowerCase().includes(search)
        );
      });

      return res.json({ items: filtered, summary });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível listar as produções sem título corrigido." });
    }
  });

  router.post("/push-p1476", async (req, res) => {
    try {
      const oauthSession = rememberOAuthSessionFromReq(req) || getValidActiveOAuthSession();
      if (!hasWikidataBotCredentials() && !oauthSession) {
        return res.status(400).json({
          error:
            "Para gravar a propriedade P1476 no Wikidata, configure WIKIDATA_BOT_USER e WIKIDATA_BOT_PASS no servidor ou faça login via OAuth da Wikipedia no menu do usuário.",
        });
      }

      const client = getAdminClient();
      const rawQid = typeof req.body?.qid === "string" ? req.body.qid.trim().toUpperCase() : "";
      if (rawQid) {
        if (!/^Q[1-9]\d*$/.test(rawQid)) {
          return res.status(400).json({ error: "QID do Wikidata inválido." });
        }
        const entities = await fetchEntities([rawQid]);
        const entity = resolveEntityFromResponse(entities, rawQid);
        const result = await syncSingleP1476FromFallback(client, rawQid, entity, oauthSession);
        if (result.action === "error" || result.action === "missing_entity") {
          return res.status(502).json({ error: result.message });
        }
        return res.json({ success: true, ...result });
      }

      if (p1476SyncState.running) {
        return res.json({
          success: true,
          alreadyRunning: true,
          message: "Sincronização de Property:P1476 já está em andamento.",
          p1476Sync: { ...p1476SyncState },
        });
      }

      startBulkP1476Sync(client, oauthSession);
      return res.json({
        success: true,
        message: "Sincronização em lote iniciada para adicionar Property:P1476 no Wikidata usando labels 'mul' ou artigo da Wikipedia.",
        p1476Sync: { ...p1476SyncState },
      });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível adicionar Property:P1476 no Wikidata." });
    }
  });

  router.post("/push-p1476/stop", async (_req, res) => {
    p1476SyncState.cancelRequested = true;
    return res.json({
      success: true,
      message: "Interrupção da sincronização de Property:P1476 solicitada.",
      p1476Sync: { ...p1476SyncState },
    });
  });

  router.post("/retry", async (req, res) => {
    try {
      const oauthSession = rememberOAuthSessionFromReq(req) || getValidActiveOAuthSession();
      const client = getAdminClient();
      const rawQid = typeof req.body?.qid === "string" ? req.body.qid.trim().toUpperCase() : "";
      if (rawQid) {
        if (!/^Q[1-9]\d*$/.test(rawQid)) {
          return res.status(400).json({ error: "QID do Wikidata inválido para reprocessamento." });
        }
        const now = new Date().toISOString();
        await client.from("wikidata_title_recovery_queue").upsert({
          wikidataid: rawQid,
          status: "processing",
          attempts: 1,
          locked_at: now,
          next_retry_at: now,
          last_error: null,
          updated_at: now,
        }, { onConflict: "wikidataid" });

        try {
          await processBatch(client, [{ wikidataid: rawQid, attempts: 1 }], oauthSession);
        } catch (err: any) {
          const message = String(err?.message || err).slice(0, 1000);
          await client.from("wikidata_title_recovery_queue").update({
            status: "failed",
            locked_at: null,
            last_error: message,
            updated_at: new Date().toISOString(),
          }).eq("wikidataid", rawQid);
          return res.status(502).json({ error: `Falha ao reprocessar ${rawQid}: ${message}` });
        }

        const { data: updatedRow } = await client
          .from("wikidata_title_recovery_queue")
          .select("*")
          .eq("wikidataid", rawQid)
          .maybeSingle();

        return res.json({
          success: true,
          message: `Reprocessamento individual de ${rawQid} concluído (${updatedRow?.status || "atualizado"}).`,
          row: updatedRow || null,
        });
      }

      const now = new Date().toISOString();
      const { error: resetError } = await client
        .from("wikidata_title_recovery_queue")
        .update({ status: "pending", attempts: 0, locked_at: null, next_retry_at: now, last_error: null, updated_at: now })
        .in("status", ["failed", "missing_entity", "no_title"]);
      if (resetError) throw resetError;

      const { error: jobError } = await client.from("wikidata_title_recovery_jobs").upsert({
        job_key: JOB_KEY, status: "running", paused: false, started_at: now,
        finished_at: null, last_error: null, updated_at: now,
      }, { onConflict: "job_key" });
      if (jobError) throw jobError;

      ensureWorker(client);
      return res.json({ success: true, message: "Registros com falha ou sem título foram reenviados para a fila." });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível reprocessar os registros." });
    }
  });

  router.post("/start", async (req, res) => {
    try {
      rememberOAuthSessionFromReq(req);
      const client = getAdminClient();
      const { error: seedError } = await client.rpc("seed_wikidata_title_recovery_queue");
      if (seedError) throw seedError;
      const now = new Date().toISOString();
      const { error: requeueNoTitleError } = await client.from("wikidata_title_recovery_queue")
        .update({ status: "pending", attempts: 0, locked_at: null, next_retry_at: now, last_error: null, updated_at: now })
        .eq("status", "no_title");
      if (requeueNoTitleError) throw requeueNoTitleError;
      const { error: recoverError } = await client.from("wikidata_title_recovery_queue")
        .update({ status: "pending", locked_at: null, next_retry_at: now, updated_at: now })
        .eq("status", "processing");
      if (recoverError) throw recoverError;
      const { error } = await client.from("wikidata_title_recovery_jobs").upsert({
        job_key: JOB_KEY, status: "running", paused: false, started_at: now,
        finished_at: null, last_error: null, updated_at: now,
      }, { onConflict: "job_key" });
      if (error) throw error;
      ensureWorker(client);
      return res.json({ success: true, message: "Recuperação de títulos iniciada (incluindo fallback 'mul', artigos da Wikipedia e gravação de P1476 quando autorizada)." });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível iniciar a recuperação." });
    }
  });

  router.post("/pause", async (_req, res) => {
    try {
      pauseRequested = true;
      const client = getAdminClient();
      const { error } = await client.from("wikidata_title_recovery_jobs").update({
        status: "paused", paused: true, updated_at: new Date().toISOString(),
      }).eq("job_key", JOB_KEY);
      if (error) throw error;
      return res.json({ success: true, message: "Pausa solicitada; o lote em andamento será concluído." });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível pausar." });
    }
  });

  router.post("/resume", async (req, res) => {
    try {
      rememberOAuthSessionFromReq(req);
      const client = getAdminClient();
      const now = new Date().toISOString();
      const { error } = await client.from("wikidata_title_recovery_jobs").update({
        status: "running", paused: false, updated_at: now,
      }).eq("job_key", JOB_KEY);
      if (error) throw error;
      ensureWorker(client);
      return res.json({ success: true, message: "Recuperação retomada." });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível retomar." });
    }
  });

  const handleBatchDeleteMovies = async (req: Request, res: Response) => {
    try {
      rememberOAuthSessionFromReq(req);
      const client = getAdminClient();
      const rawQids = Array.isArray(req.body?.qids) ? req.body.qids : [];
      const qids = [
        ...new Set(
          rawQids
            .map((v: unknown) => (typeof v === "string" ? v.trim().toUpperCase() : ""))
            .filter((v: string) => /^Q[1-9]\d*$/.test(v))
        ),
      ];

      if (!qids.length) {
        return res.status(400).json({ error: "Nenhum QID válido informado para exclusão." });
      }

      let totalDeletedMovies = 0;
      const deletedQidsSet = new Set<string>();
      const chunkSize = 80;

      for (let i = 0; i < qids.length; i += chunkSize) {
        const chunk = qids.slice(i, i + chunkSize);

        // Match movies case-insensitively (handles lowercase qids or whitespace)
        const orFilter = chunk.map((qid) => `wikidataid.ilike.${qid}`).join(",");
        const { data: matchedRows, error: findErr } = await client
          .from("movies")
          .select("id,wikidataid")
          .or(orFilter);

        if (findErr) throw findErr;

        const movieIds = (matchedRows || []).map((r: any) => r.id).filter(Boolean);
        for (const r of matchedRows || []) {
          const norm = String(r?.wikidataid || "").trim().toUpperCase();
          if (norm) deletedQidsSet.add(norm);
        }

        if (movieIds.length > 0) {
          const { error: moviesErr, count: moviesCount } = await client
            .from("movies")
            .delete({ count: "exact" })
            .in("id", movieIds);
          if (moviesErr) throw moviesErr;
          totalDeletedMovies += moviesCount ?? movieIds.length;
        } else {
          const { error: moviesErr, count: moviesCount } = await client
            .from("movies")
            .delete({ count: "exact" })
            .in("wikidataid", chunk);
          if (moviesErr) throw moviesErr;
          totalDeletedMovies += moviesCount ?? 0;
        }

        const { error: queueErr } = await client
          .from("wikidata_title_recovery_queue")
          .delete()
          .in("wikidataid", chunk);
        if (queueErr) throw queueErr;
      }

      const effectiveCount = totalDeletedMovies || qids.length;
      return res.json({
        success: true,
        deletedCount: totalDeletedMovies,
        deletedQids: deletedQidsSet.size ? Array.from(deletedQidsSet) : qids,
        message: `${effectiveCount} produção(ões) visual(is) excluída(s) com sucesso do Supabase.`,
      });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível excluir as produções selecionadas." });
    }
  };

  router.post("/movies/batch-delete", handleBatchDeleteMovies);
  router.delete("/movies", handleBatchDeleteMovies);

  return router;
}
