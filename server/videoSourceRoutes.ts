import express, { type Request, type Response, type NextFunction } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { verifyClassicFlixAdmin } from "./adminAuth.ts";

const DEFAULT_SUPABASE_URL = "https://rqtlqqmdldpsrtuviedy.supabase.co";
const NO_MEDIA_VALUE = "no-midia";
const requestWindows = new Map<string, { startedAt: number; count: number }>();

const getAdminClient = (): SupabaseClient => {
  const url = process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_ROLE_KEY não está configurada no servidor.");
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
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
  if (current.count >= 90) return res.status(429).json({ error: "Muitas operações de fontes de vídeo. Aguarde um minuto." });
  current.count += 1;
  return next();
}

const normalizeQid = (value: unknown): string => String(value || "").trim().toUpperCase();

export function createVideoSourceRouter() {
  const router = express.Router();
  router.use(rateLimit, verifyClassicFlixAdmin);

  router.post("/", async (req, res) => {
    const body = req.body || {};
    const action = String(body.action || "");
    const qid = normalizeQid(body.wikidataId);
    if (action !== "status" && !/^Q[1-9]\\d*$/.test(qid)) {
      return res.status(400).json({ error: "QID inválido ou ausente." });
    }

    let client: SupabaseClient;
    try {
      client = getAdminClient();
    } catch (error: any) {
      return res.status(503).json({ error: error?.message || "Acesso administrativo ao Supabase indisponível." });
    }

    try {
      if (action === "status") {
        const qids = Array.isArray(body.wikidataIds)
          ? [...new Set(body.wikidataIds.map(normalizeQid).filter((value: string) => /^Q[1-9]\\d*$/.test(value)))]
          : [];
        if (qids.length > 500) return res.status(400).json({ error: "Consulte no máximo 500 QIDs por solicitação." });
        if (!qids.length) return res.json({ items: [] });
        const { data, error } = await client.from("movies").select("wikidataid, videourl").in("wikidataid", qids);
        if (error) throw error;
        return res.json({ items: (data || []).map((row: any) => ({
          wikidataId: normalizeQid(row.wikidataid),
          videoUrl: String(row.videourl || "").trim(),
        })) });
      }

      if (action === "save" || action === "no-media") {
        const videoUrl = action === "no-media" ? NO_MEDIA_VALUE : String(body.videoUrl || "").trim();
        if (action === "save") {
          let parsed: URL;
          try { parsed = new URL(videoUrl); } catch { return res.status(400).json({ error: "URL de vídeo inválida." }); }
          const allowed = new Set(["archive.org", "www.archive.org", "commons.wikimedia.org", "upload.wikimedia.org", "youtube.com", "www.youtube.com", "youtu.be", "vimeo.com", "www.vimeo.com", "player.vimeo.com"]);
          if (parsed.protocol !== "https:" || !allowed.has(parsed.hostname.toLowerCase())) {
            return res.status(400).json({ error: "A fonte precisa ser HTTPS e pertencer a um provedor permitido." });
          }
        }
        const { data, error } = await client.from("movies")
          .update({ videourl: videoUrl })
          .ilike("wikidataid", qid)
          .select("wikidataid, videourl")
          .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: `Nenhuma produção com QID ${qid} foi atualizada.` });
        if (String(data.videourl || "").trim() !== videoUrl) {
          return res.status(409).json({ error: `O Supabase não confirmou videourl para ${qid}.` });
        }
        return res.json({ success: true, wikidataId: normalizeQid(data.wikidataid), videoUrl: data.videourl });
      }

      return res.status(400).json({ error: "Ação de fonte de vídeo desconhecida." });
    } catch (error: any) {
      console.error("[Video sources] Supabase operation failed:", error);
      return res.status(500).json({ error: error?.message || "Falha ao operar fontes de vídeo no Supabase." });
    }
  });

  return router;
}
