import express, { type Request, type Response, type NextFunction } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { translateTextNode } from "./translateRoutes.ts";

const ADMIN_EMAIL = "liclopes@gmail.com";
const JOB_KEY = "wikidata_titles";
const BATCH_SIZE = 35;
const BATCH_DELAY_MS = 1400;
const MAX_ATTEMPTS = 5;
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY ||
  "AIzaSyBLtswBOdch7tmJ1yySKi-S0HG7j_ZkSP0";

type QueueItem = { wikidataid: string; attempts: number };
let workerPromise: Promise<void> | null = null;
let pauseRequested = false;
const requestWindows = new Map<string, { startedAt: number; count: number }>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const getAdminClient = (): SupabaseClient => {
  const url = process.env.SUPABASE_URL || "https://rqtlqqmdldpsrtuviedy.supabase.co";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY não configurada no backend.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
};

async function verifyAdmin(req: Request, res: Response, next: NextFunction) {
  const token = (req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Autenticação Firebase necessária." });
  try {
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
      { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: token }), signal: AbortSignal.timeout(10000) }
    );
    const data = await response.json().catch(() => ({})) as any;
    const user = data?.users?.[0];
    if (!response.ok || !user) return res.status(401).json({ error: "Token Firebase inválido ou expirado." });
    if (user.disabled || user.emailVerified !== true ||
        String(user.email || "").toLowerCase() !== ADMIN_EMAIL) {
      return res.status(403).json({ error: "Conta sem permissão para recuperar títulos." });
    }
    return next();
  } catch {
    return res.status(503).json({ error: "Não foi possível validar a autenticação." });
  }
}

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
  if (current.count >= 30) return res.status(429).json({ error: "Limite administrativo atingido. Aguarde um minuto." });
  current.count += 1;
  return next();
}

async function getCounts(client: SupabaseClient) {
  const statuses = ["pending", "processing", "completed", "no_title", "missing_entity", "failed"];
  const counts: Record<string, number> = {};
  for (const status of statuses) {
    const { count, error } = await client.from("wikidata_title_recovery_queue")
      .select("wikidataid", { count: "exact", head: true }).eq("status", status);
    if (error) throw error;
    counts[status] = count || 0;
  }
  counts.total = statuses.reduce((sum, status) => sum + counts[status], 0);
  return counts;
}

async function fetchEntities(qids: string[]) {
  const params = new URLSearchParams({
    action: "wbgetentities", ids: qids.join("|"), props: "labels|claims",
    languages: "en|pt", format: "json", formatversion: "2", maxlag: "15",
  });
  const response = await fetch(`https://www.wikidata.org/w/api.php?${params}`, {
    headers: { Accept: "application/json",
      "User-Agent": "ClassicFlix/1.0 (https://classicflix.app; mailto:liclopes@gmail.com)" },
    signal: AbortSignal.timeout(30000),
  });
  const payload = await response.json().catch(() => ({})) as any;
  if (!response.ok || payload?.error) {
    const error: any = new Error(payload?.error?.info || `Wikidata HTTP ${response.status}`);
    error.transient = response.status === 429 || response.status === 503 ||
      String(payload?.error?.code || "").toLowerCase() === "maxlag";
    error.retryAfter = Number(response.headers.get("retry-after") || 0);
    throw error;
  }
  return payload.entities || {};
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

async function processBatch(client: SupabaseClient, items: QueueItem[]) {
  const entities = await fetchEntities(items.map((item) => item.wikidataid));
  for (const item of items) {
    const qid = item.wikidataid;
    const entity = entities[qid];
    const now = new Date().toISOString();
    if (!entity || entity.missing !== undefined) {
      await client.from("wikidata_title_recovery_queue").update({
        status: "missing_entity", processed_at: now, locked_at: null,
        last_error: "Entidade não encontrada no Wikidata.", updated_at: now,
      }).eq("wikidataid", qid);
      continue;
    }

    const original = selectOriginalTitle(entity.claims || {});
    const english = String(entity.labels?.en?.value || "").trim();
    const portugueseLabel = String(entity.labels?.pt?.value || "").trim();

    const { data: movie, error: movieError } = await client.from("movies")
      .select("wikidataid,title,titlept,originaltitle").eq("wikidataid", qid).maybeSingle();
    if (movieError) throw movieError;
    if (!movie) {
      await client.from("wikidata_title_recovery_queue").update({
        status: "missing_entity", processed_at: now, locked_at: null,
        last_error: "QID não possui registro correspondente em public.movies.", updated_at: now,
      }).eq("wikidataid", qid);
      continue;
    }

    const patch: Record<string, unknown> = {};
    const changed: string[] = [];
    if (!String(movie.originaltitle || "").trim() && original.text) {
      patch.originaltitle = original.text; changed.push("originaltitle");
    }
    if (!String(movie.title || "").trim() && english) {
      patch.title = english; changed.push("title");
    }

    let titlePt = portugueseLabel;
    let translationProvider = "";
    if (!titlePt && !String(movie.titlept || "").trim()) {
      const sourceText = english || original.text;
      const sourceLanguage = english ? "en" : original.language || "auto";
      if (sourceText) {
        const translated = await translateTextNode(sourceText, sourceLanguage, "pt");
        titlePt = translated.translatedText;
        translationProvider = translated.provider;
      }
    }
    if (!String(movie.titlept || "").trim() && titlePt) {
      patch.titlept = titlePt; changed.push("titlept");
    }

    if (Object.keys(patch).length) {
      const { error } = await client.from("movies").update(patch).eq("wikidataid", qid);
      if (error) throw error;
    }

    const hasAnySource = Boolean(original.text || english || portugueseLabel);
    await client.from("wikidata_title_recovery_queue").update({
      status: hasAnySource ? "completed" : "no_title",
      processed_at: now, locked_at: null,
      original_title: original.text || null, original_language: original.language || null,
      english_title: english || null, portuguese_title: portugueseLabel || titlePt || null,
      translation_provider: translationProvider || null, changed_fields: changed,
      last_error: null, updated_at: now,
    }).eq("wikidataid", qid);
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
      if (counts.pending > 0 || counts.processing > 0) { await sleep(2500); continue; }
      await client.from("wikidata_title_recovery_jobs").update({
        status: counts.failed ? "completed_with_errors" : "completed",
        paused: false, finished_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).eq("job_key", JOB_KEY);
      return;
    }

    try {
      await processBatch(client, items);
    } catch (error: any) {
      const message = String(error?.message || error).slice(0, 1000);
      const transient = Boolean(error?.transient) || /429|503|maxlag|timeout|fetch failed/i.test(message);
      const delay = Math.min(300, Math.max(Number(error?.retryAfter) || 0, transient ? 20 : 10) * 1000);
      for (const item of items) {
        const retry = transient || item.attempts < MAX_ATTEMPTS;
        await client.from("wikidata_title_recovery_queue").update({
          status: retry ? "pending" : "failed",
          next_retry_at: new Date(Date.now() + delay).toISOString(),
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

export function createWikidataTitleRecoveryRouter() {
  const router = express.Router();
  router.use(rateLimit, verifyAdmin);

  router.get("/status", async (_req, res) => {
    try {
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
      return res.json({ job: job || null, counts });
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Não foi possível consultar o processamento." });
    }
  });

  router.post("/start", async (_req, res) => {
    try {
      const client = getAdminClient();
      const { error: seedError } = await client.rpc("seed_wikidata_title_recovery_queue");
      if (seedError) throw seedError;
      const now = new Date().toISOString();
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
      return res.json({ success: true, message: "Recuperação de títulos iniciada. Somente campos vazios serão preenchidos." });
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

  router.post("/resume", async (_req, res) => {
    try {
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

  return router;
}
