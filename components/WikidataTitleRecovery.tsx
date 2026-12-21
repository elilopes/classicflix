import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ADMIN_AUTH_UPDATED_EVENT, buildAdminRequestInit, hasClientAdminSession } from "../utils/adminAuth";
import { deleteSupabaseMovies } from "../services/supabaseClient";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Languages,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
} from "lucide-react";

type Counts = {
  pending: number;
  processing: number;
  completed: number;
  no_title: number;
  missing_entity: number;
  failed: number;
  total: number;
};

type WikidataWriteStatus = {
  botConfigured: boolean;
  oauthAuthenticated: boolean;
  oauthUsername: string | null;
  canWriteP1476: boolean;
};

type P1476SyncState = {
  running: boolean;
  cancelRequested: boolean;
  total: number;
  checked: number;
  added: number;
  addedFromWiki?: number;
  alreadyHadP1476: number;
  noMulLabel: number;
  updatedMovies: number;
  errors: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastMessage: string;
  lastError: string | null;
};

type UnresolvedSummary = {
  total: number;
  failed: number;
  missing_entity: number;
  no_title: number;
  incomplete: number;
  missing_qid: number;
  not_queued: number;
  pending: number;
};

type UnresolvedItem = {
  id: string;
  wikidataid: string;
  validQid: boolean;
  year: number | null;
  type: string;
  title: string;
  titlept: string;
  originaltitle: string;
  missingFields: Array<"title" | "titlept" | "originaltitle">;
  queueStatus: string;
  attempts: number;
  lastError: string | null;
  reason: string;
  wikidataOriginalTitle: string | null;
  wikidataOriginalLanguage: string | null;
  wikidataEnglishTitle: string | null;
  wikidataPortugueseTitle: string | null;
  hasP1476OnWikidata?: boolean;
  usedMulFallback?: boolean;
  usedWikiFallback?: boolean;
  wikipediaSite?: string | null;
  wikipediaTitle?: string | null;
  wikipediaUrl?: string | null;
  p1476AddedToWikidata?: boolean;
  changedFields: string[];
  updatedAt: string | null;
};

const EMPTY: Counts = { pending: 0, processing: 0, completed: 0, no_title: 0, missing_entity: 0, failed: 0, total: 0 };
const EMPTY_WRITE: WikidataWriteStatus = {
  botConfigured: false,
  oauthAuthenticated: false,
  oauthUsername: null,
  canWriteP1476: false,
};
const EMPTY_P1476_SYNC: P1476SyncState = {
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
const EMPTY_SUMMARY: UnresolvedSummary = {
  total: 0,
  failed: 0,
  missing_entity: 0,
  no_title: 0,
  incomplete: 0,
  missing_qid: 0,
  not_queued: 0,
  pending: 0,
};

const STATUS_META: Record<string, { label: string; badgeClass: string }> = {
  failed: { label: "Falha (erro)", badgeClass: "bg-danger text-white" },
  missing_entity: { label: "QID/registro ausente", badgeClass: "bg-warning text-dark" },
  no_title: { label: "Sem títulos no Wikidata", badgeClass: "bg-warning text-dark" },
  incomplete: { label: "Parcial / campo ainda vazio", badgeClass: "bg-info text-dark" },
  missing_qid: { label: "Sem QID no catálogo", badgeClass: "bg-danger text-white" },
  not_queued: { label: "Ainda não enfileirado", badgeClass: "bg-secondary text-white" },
  pending: { label: "Pendente na fila", badgeClass: "bg-secondary text-white" },
  processing: { label: "Em processamento", badgeClass: "bg-primary text-white" },
};

const PAGE_SIZE = 50;

export const WikidataTitleRecovery: React.FC<{ onRefresh?: () => void }> = ({ onRefresh }) => {
  const [job, setJob] = useState<any>(null);
  const [counts, setCounts] = useState<Counts>(EMPTY);
  const [wikidataWrite, setWikidataWrite] = useState<WikidataWriteStatus>(EMPTY_WRITE);
  const [p1476Sync, setP1476Sync] = useState<P1476SyncState>(EMPTY_P1476_SYNC);
  const [unresolved, setUnresolved] = useState<UnresolvedItem[]>([]);
  const [summary, setSummary] = useState<UnresolvedSummary>(EMPTY_SUMMARY);
  const [loadingList, setLoadingList] = useState(false);
  const [retryingQid, setRetryingQid] = useState<string | null>(null);
  const [pushingQid, setPushingQid] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedQids, setSelectedQids] = useState<string[]>([]);
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [deleteAlert, setDeleteAlert] = useState<{ type: "warning" | "success" | "danger"; text: string } | null>(null);
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const fetchUnresolved = useCallback(async (silent = false) => {
    if (!hasClientAdminSession()) return;
    if (!silent) setLoadingList(true);
    try {
      const reqInit = await buildAdminRequestInit();
      const response = await fetch("/api/admin/wikidata-title-recovery/unresolved", reqInit);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Falha ao listar produções não corrigidas.");
      const nextItems: UnresolvedItem[] = Array.isArray(payload.items) ? payload.items : [];
      setUnresolved(nextItems);
      setSummary(payload.summary || EMPTY_SUMMARY);
      const remainingQids = new Set(nextItems.map((item) => item.wikidataid));
      setSelectedQids((prev) => prev.filter((qid) => remainingQids.has(qid)));
    } catch (e: any) {
      if (!silent) {
        const errMsg = e?.message || String(e);
        setError(errMsg);
        setDeleteAlert({ type: "danger", text: errMsg });
      }
    } finally {
      if (!silent) setLoadingList(false);
    }
  }, []);

  const request = async (action: "status" | "start" | "pause" | "resume") => {
    const reqInit = await buildAdminRequestInit({
      method: action === "status" ? "GET" : "POST",
    });
    const response = await fetch(`/api/admin/wikidata-title-recovery/${action}`, reqInit);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "Falha na operação de recuperação.");
    if (action === "status") {
      setJob(payload.job || null);
      setCounts(payload.counts || EMPTY);
      setWikidataWrite(payload.wikidataWrite || EMPTY_WRITE);
      setP1476Sync(payload.p1476Sync || EMPTY_P1476_SYNC);
    } else {
      setMessage(payload.message || "Operação concluída.");
      if (action === "start" || action === "resume") onRefresh?.();
      await Promise.all([request("status"), fetchUnresolved(true)]);
    }
  };

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        if (!hasClientAdminSession()) return;
        const reqInit = await buildAdminRequestInit();
        const response = await fetch("/api/admin/wikidata-title-recovery/status", reqInit);
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || "Falha ao consultar status.");
        if (active) {
          setJob(payload.job || null);
          setCounts(payload.counts || EMPTY);
          setWikidataWrite(payload.wikidataWrite || EMPTY_WRITE);
          setP1476Sync(payload.p1476Sync || EMPTY_P1476_SYNC);
          setError("");
        }
      } catch (e: any) {
        if (active) setError(e?.message || String(e));
      }
    };
    void refresh();
    void fetchUnresolved(false);
    const onAuthUpdated = () => {
      void refresh();
      void fetchUnresolved(false);
    };
    window.addEventListener(ADMIN_AUTH_UPDATED_EVENT, onAuthUpdated);
    const timer = window.setInterval(() => {
      void refresh();
      void fetchUnresolved(true);
    }, 8000);
    return () => {
      active = false;
      window.removeEventListener(ADMIN_AUTH_UPDATED_EVENT, onAuthUpdated);
      window.clearInterval(timer);
    };
  }, [fetchUnresolved]);

  const run = async (action: "start" | "pause" | "resume") => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await request(action);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRetrySingle = async (qid: string) => {
    if (!hasClientAdminSession()) {
      setError("Entre com uma conta administradora autorizada.");
      return;
    }
    setRetryingQid(qid);
    setError("");
    setMessage("");
    try {
      const reqInit = await buildAdminRequestInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qid }),
      });
      const response = await fetch("/api/admin/wikidata-title-recovery/retry", reqInit);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Falha ao reprocessar ${qid}.`);
      setMessage(payload.message || `Reprocessamento de ${qid} concluído.`);
      onRefresh?.();
      await Promise.all([request("status"), fetchUnresolved(true)]);
    } catch (e: any) {
      setError(e?.message || String(e));
      await fetchUnresolved(true);
    } finally {
      setRetryingQid(null);
    }
  };

  const handleRetryFailedAll = async () => {
    if (!hasClientAdminSession()) {
      setError("Entre com uma conta administradora autorizada.");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const reqInit = await buildAdminRequestInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const response = await fetch("/api/admin/wikidata-title-recovery/retry", reqInit);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Falha ao reenviar registros.");
      setMessage(payload.message || "Registros reenviados para a fila.");
      await Promise.all([request("status"), fetchUnresolved(true)]);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePushP1476Single = async (qid: string) => {
    if (!hasClientAdminSession()) {
      setError("Entre com uma conta administradora autorizada.");
      return;
    }
    setPushingQid(qid);
    setError("");
    setMessage("");
    try {
      const reqInit = await buildAdminRequestInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qid }),
      });
      const response = await fetch("/api/admin/wikidata-title-recovery/push-p1476", reqInit);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `Falha ao adicionar P1476 em ${qid}.`);
      setMessage(payload.message || `Property:P1476 processada para ${qid}.`);
      onRefresh?.();
      await Promise.all([request("status"), fetchUnresolved(true)]);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setPushingQid(null);
    }
  };

  const handlePushP1476All = async () => {
    if (!hasClientAdminSession()) {
      setError("Entre com uma conta administradora autorizada.");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const reqInit = await buildAdminRequestInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      const response = await fetch("/api/admin/wikidata-title-recovery/push-p1476", reqInit);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Falha ao sincronizar Property:P1476 no Wikidata.");
      setMessage(payload.message || "Sincronização de Property:P1476 iniciada.");
      if (payload.p1476Sync) setP1476Sync(payload.p1476Sync);
      await request("status");
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleStopP1476Sync = async () => {
    if (!hasClientAdminSession()) return;
    try {
      const reqInit = await buildAdminRequestInit({ method: "POST" });
      const response = await fetch("/api/admin/wikidata-title-recovery/push-p1476/stop", reqInit);
      const payload = await response.json().catch(() => ({}));
      if (payload.p1476Sync) setP1476Sync(payload.p1476Sync);
      setMessage(payload.message || "Interrupção solicitada.");
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  };

  const handleDeleteSelected = async () => {
    if (!selectedQids.length) {
      const msg = "Selecione ao menos uma produção visual para excluir.";
      setError(msg);
      setDeleteAlert({ type: "danger", text: msg });
      return;
    }
    if (!hasClientAdminSession()) {
      const msg = "Entre com uma conta administradora autorizada.";
      setError(msg);
      setDeleteAlert({ type: "danger", text: msg });
      return;
    }

    const qidsToDelete = [...selectedQids];
    setError("");
    setMessage("Excluindo produções visuais selecionadas");
    setDeleteAlert({ type: "warning", text: "Excluindo produções visuais selecionadas" });
    setDeletingSelected(true);
    setBusy(true);

    try {
      const reqInit = await buildAdminRequestInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qids: qidsToDelete }),
      });
      const response = await fetch("/api/admin/wikidata-title-recovery/movies/batch-delete", reqInit);
      const payload = await response.json().catch(() => ({}));

      if (!response.ok) {
        if (response.status === 503) {
          await deleteSupabaseMovies(qidsToDelete);
        } else {
          throw new Error(payload.error || "Falha ao excluir produções selecionadas.");
        }
      }

      const deletedSet = new Set(
        (Array.isArray(payload.deletedQids) && payload.deletedQids.length ? payload.deletedQids : qidsToDelete).map(
          (q: unknown) => String(q || "").trim().toUpperCase()
        )
      );

      const remaining = unresolved.filter(
        (item) => !deletedSet.has(String(item.wikidataid || "").trim().toUpperCase())
      );
      setUnresolved(remaining);
      setSummary({
        total: remaining.length,
        failed: remaining.filter((i) => i.queueStatus === "failed").length,
        missing_entity: remaining.filter((i) => i.queueStatus === "missing_entity").length,
        no_title: remaining.filter((i) => i.queueStatus === "no_title").length,
        incomplete: remaining.filter((i) => i.queueStatus === "incomplete").length,
        missing_qid: remaining.filter((i) => i.queueStatus === "missing_qid").length,
        not_queued: remaining.filter((i) => i.queueStatus === "not_queued").length,
        pending: remaining.filter((i) => i.queueStatus === "pending" || i.queueStatus === "processing").length,
      });
      setSelectedQids([]);
      const successMsg = payload.message || `${qidsToDelete.length} produção(ões) visual(is) excluída(s) com sucesso do Supabase.`;
      setMessage(successMsg);
      setDeleteAlert({ type: "success", text: successMsg });

      onRefresh?.();
      await Promise.all([request("status"), fetchUnresolved(true)]);
    } catch (e: any) {
      const errMsg = e?.message || String(e);
      setError(errMsg);
      setMessage("");
      setDeleteAlert({ type: "danger", text: errMsg });
    } finally {
      setDeletingSelected(false);
      setBusy(false);
    }
  };

  const toggleSelectAllVisible = () => {
    const validVisibleQids = visibleItems.filter((i) => i.validQid && i.wikidataid).map((i) => i.wikidataid);
    const allSelected = validVisibleQids.every((qid) => selectedQids.includes(qid));
    if (allSelected) {
      setSelectedQids((prev) => prev.filter((q) => !validVisibleQids.includes(q)));
    } else {
      setSelectedQids((prev) => Array.from(new Set([...prev, ...validVisibleQids])));
    }
  };

  const toggleSelectOne = (qid: string) => {
    setSelectedQids((prev) =>
      prev.includes(qid) ? prev.filter((q) => q !== qid) : [...prev, qid]
    );
  };

  const filteredItems = useMemo(() => {
    const query = searchTerm.trim().toLocaleLowerCase();
    return unresolved.filter((item) => {
      if (statusFilter !== "all") {
        if (statusFilter === "pending") {
          if (item.queueStatus !== "pending" && item.queueStatus !== "processing") return false;
        } else if (item.queueStatus !== statusFilter) {
          return false;
        }
      }
      if (!query) return true;
      return (
        item.wikidataid.toLocaleLowerCase().includes(query) ||
        item.title.toLocaleLowerCase().includes(query) ||
        item.titlept.toLocaleLowerCase().includes(query) ||
        item.originaltitle.toLocaleLowerCase().includes(query) ||
        (item.wikipediaTitle || "").toLocaleLowerCase().includes(query) ||
        (item.wikipediaSite || "").toLocaleLowerCase().includes(query) ||
        item.reason.toLocaleLowerCase().includes(query) ||
        (item.lastError || "").toLocaleLowerCase().includes(query)
      );
    });
  }, [unresolved, statusFilter, searchTerm]);

  const pageCount = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const visibleItems = filteredItems.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const exportCsv = () => {
    const columns = [
      "wikidataid",
      "queueStatus",
      "missingFields",
      "title",
      "titlept",
      "originaltitle",
      "wikidataEnglishTitle",
      "wikidataPortugueseTitle",
      "wikidataOriginalTitle",
      "wikipediaSite",
      "wikipediaTitle",
      "wikipediaUrl",
      "attempts",
      "reason",
      "lastError",
    ];
    const quote = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csv = [
      columns.join(","),
      ...filteredItems.map((item) =>
        columns
          .map((col) => {
            const val = (item as any)[col];
            return quote(Array.isArray(val) ? val.join("|") : val);
          })
          .join(",")
      ),
    ].join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "classicflix-titulos-nao-corrigidos.csv";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const done = counts.completed + counts.no_title + counts.missing_entity + counts.failed;
  const percent = counts.total ? Math.min(100, Math.round((done / counts.total) * 100)) : 0;
  const running = job?.status === "running" && !job?.paused;

  return (
    <div className="d-flex flex-column gap-3">
      <div className="card bg-black border-secondary p-3">
        <h6 className="text-info fw-bold d-flex align-items-center gap-2">
          <Languages size={18} /> Recuperação e preenchimento de títulos Wikidata
        </h6>
        <p className="small text-secondary mb-2">
          Processo independente da Auditoria de divergências. Consulta <code>P1476</code>, os rótulos em inglês/português, o rótulo padrão para todos os idiomas (<code>labels.mul</code> / <em>default for all languages</em>) e os artigos vinculados na <strong>Wikipedia</strong> (<code>sitelinks</code>). Preenche somente campos vazios em{" "}
          <code>public.movies</code> e adiciona a propriedade <code>P1476</code> no Wikidata quando ausente usando <code>labels.mul</code> ou o título do artigo na Wikipedia.
        </p>
        <ul className="small text-secondary mb-3">
          <li>
            <strong>originaltitle &amp; P1476:</strong> texto exato de <code>P1476</code>; quando ausente, usa <code>labels.mul</code> e, se também não existir, usa o título do artigo na <strong>Wikipedia</strong> (removendo sufixos como <code>(film)</code>, <code>(filme)</code>, <code>(фильм)</code> e priorizando o idioma original <code>P364</code>), além de adicionar <code>P1476</code> no Wikidata.
          </li>
          <li>
            <strong>title:</strong> <code>labels.en</code>, <code>labels.mul</code>, título do artigo na <code>enwiki</code> ou tradução automática do artigo da Wikipedia.
          </li>
          <li>
            <strong>titlept:</strong> <code>labels.pt</code>, artigo na <code>ptwiki</code> ou tradução automática para PT-BR a partir de <code>labels.en</code>, <code>P1476</code>, <code>labels.mul</code> ou Wikipedia.
          </li>
        </ul>

        <div className={`alert ${wikidataWrite.canWriteP1476 ? "alert-success" : "alert-warning"} py-2 small mb-3`}>
          {wikidataWrite.oauthAuthenticated ? (
            <span>
              <strong>Gravação P1476 no Wikidata ativa:</strong> via OAuth Wikipedia ({wikidataWrite.oauthUsername || "sessão conectada"})
              {wikidataWrite.botConfigured ? " + Bot ClassicFlix em fallback." : "."}
            </span>
          ) : wikidataWrite.botConfigured ? (
            <span>
              <strong>Gravação P1476 no Wikidata ativa:</strong> via Bot ClassicFlix configurado no servidor.
            </span>
          ) : (
            <span>
              <strong>Aviso para gravação no Wikidata:</strong> o preenchimento no catálogo com <code>labels.mul</code> e artigos da Wikipedia funciona normalmente, mas para adicionar a propriedade <code>P1476</code> diretamente no Wikidata configure <code>WIKIDATA_BOT_USER</code> / <code>WIKIDATA_BOT_PASS</code> nos Secrets do servidor ou conecte sua conta Wikipedia via OAuth no menu do usuário.
            </span>
          )}
        </div>

        <div className="d-flex flex-wrap gap-2">
          {!running && job?.status !== "paused" && (
            <button className="btn btn-info fw-bold d-flex align-items-center gap-2" disabled={busy} onClick={() => void run("start")}>
              {busy ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />} Iniciar / reprocessar pendentes
            </button>
          )}
          {running && (
            <button className="btn btn-outline-warning d-flex align-items-center gap-2" disabled={busy} onClick={() => void run("pause")}>
              <Pause size={16} /> Pausar após lote
            </button>
          )}
          {job?.status === "paused" && (
            <button className="btn btn-outline-info d-flex align-items-center gap-2" disabled={busy} onClick={() => void run("resume")}>
              <Play size={16} /> Retomar
            </button>
          )}
          <button className="btn btn-outline-light d-flex align-items-center gap-2" disabled={busy || running} onClick={() => void run("start")}>
            <RefreshCw size={16} /> Reexaminar campos vazios
          </button>
          {summary.failed + summary.missing_entity + summary.no_title > 0 && (
            <button
              className="btn btn-outline-warning d-flex align-items-center gap-2"
              disabled={busy || running}
              onClick={() => void handleRetryFailedAll()}
              title="Reenvia itens com erro, QID ausente ou sem título no Wikidata para nova tentativa"
            >
              <RotateCcw size={16} /> Reprocessar falhas e sem título
            </button>
          )}
          {!p1476Sync.running ? (
            <button
              className="btn btn-outline-success d-flex align-items-center gap-2"
              disabled={busy || !wikidataWrite.canWriteP1476}
              onClick={() => void handlePushP1476All()}
              title="Percorre o catálogo no Wikidata e adiciona Property:P1476 usando labels 'mul' ou artigo da Wikipedia onde P1476 estiver ausente"
            >
              <Upload size={16} /> Adicionar P1476 no Wikidata (mul / Wikipedia)
            </button>
          ) : (
            <button
              className="btn btn-outline-danger d-flex align-items-center gap-2"
              onClick={() => void handleStopP1476Sync()}
            >
              <Square size={16} /> Parar envio P1476
            </button>
          )}
        </div>

        {(p1476Sync.running || p1476Sync.checked > 0) && (
          <div className="border border-success rounded p-2 mt-3 small">
            <div className="d-flex justify-content-between align-items-center mb-1">
              <strong className="text-success d-flex align-items-center gap-2">
                {p1476Sync.running && <Loader2 size={14} className="animate-spin" />}
                Sincronização Property:P1476 via labels.mul e Wikipedia
              </strong>
              <span>
                {p1476Sync.checked.toLocaleString("pt-BR")} / {p1476Sync.total.toLocaleString("pt-BR")} verificados
              </span>
            </div>
            <div className="text-secondary">
              Adicionadas no Wikidata: <strong className="text-success">{p1476Sync.added}</strong>
              {Number(p1476Sync.addedFromWiki || 0) > 0 && ` (${p1476Sync.addedFromWiki} via Wikipedia)`} · Já tinham P1476:{" "}
              <strong>{p1476Sync.alreadyHadP1476}</strong> · Sem mul/Wikipedia: <strong>{p1476Sync.noMulLabel}</strong> · Filmes atualizados:{" "}
              <strong>{p1476Sync.updatedMovies}</strong> · Erros: <strong className="text-danger">{p1476Sync.errors}</strong>
            </div>
            {p1476Sync.lastMessage && <div className="text-info mt-1">{p1476Sync.lastMessage}</div>}
            {p1476Sync.lastError && <div className="text-danger mt-1">{p1476Sync.lastError}</div>}
          </div>
        )}

        {error && <div className="alert alert-danger py-2 small mt-3 mb-0">{error}</div>}
        {message && <div className="alert alert-info py-2 small mt-3 mb-0">{message}</div>}
        {job?.last_error && <div className="alert alert-warning py-2 small mt-3 mb-0">{job.last_error}</div>}
      </div>

      <div className="card bg-black border-secondary p-3">
        <div className="d-flex justify-content-between small mb-2">
          <span className="text-secondary">
            Progresso ({done.toLocaleString("pt-BR")} / {counts.total.toLocaleString("pt-BR")})
          </span>
          <strong>{percent}%</strong>
        </div>
        <div className="progress bg-secondary mb-3" style={{ height: 10 }}>
          <div className="progress-bar bg-info" style={{ width: `${percent}%` }} />
        </div>
        <div className="row g-2 text-center">
          {[
            ["Pendentes", counts.pending, "text-secondary"],
            ["Em processamento", counts.processing, "text-info"],
            ["Concluídos", counts.completed, "text-success"],
            ["Sem títulos no Wikidata", counts.no_title, "text-warning"],
            ["QID/registro ausente", counts.missing_entity, "text-warning"],
            ["Falhas", counts.failed, "text-danger"],
          ].map(([label, value, color]) => (
            <div className="col-6 col-md-4" key={String(label)}>
              <div className="border border-secondary rounded p-2">
                <strong className={String(color)}>{Number(value).toLocaleString("pt-BR")}</strong>
                <div className="small text-secondary">{label}</div>
              </div>
            </div>
          ))}
        </div>
        <div className="small text-secondary mt-3">
          <ShieldCheck size={14} className="me-1" /> Atualização protegida no backend, autenticada pela conta administradora. O job e os resultados ficam registrados no Supabase para retomada.
        </div>
      </div>

      <div className="card bg-black border-secondary p-3">
        <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
          <div>
            <h6 className="text-warning fw-bold d-flex align-items-center gap-2 mb-1">
              <AlertTriangle size={17} /> Produções visuais sem título corrigido ({filteredItems.length.toLocaleString("pt-BR")})
            </h6>
            <div className="small text-secondary">
              Lista produções com erro na recuperação, sem retorno no Wikidata ou que ainda possuem <code>title</code>, <code>titlept</code> ou{" "}
              <code>originaltitle</code> vazio em <code>public.movies</code>.
            </div>
          </div>
          <div className="d-flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-sm btn-outline-info d-flex align-items-center gap-1"
              disabled={loadingList || deletingSelected}
              onClick={() => {
                setDeleteAlert(null);
                void fetchUnresolved(false);
              }}
            >
              {loadingList ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              <span>Atualizar lista</span>
            </button>
            {(filteredItems.length > 0 || deletingSelected || selectedQids.length > 0) && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-danger d-flex align-items-center gap-1"
                  disabled={busy || deletingSelected || selectedQids.length === 0}
                  aria-busy={deletingSelected}
                  onClick={() => void handleDeleteSelected()}
                  title="Excluir do Supabase todas as produções visuais selecionadas"
                >
                  {deletingSelected ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                  <span>Excluir selecionados ({selectedQids.length})</span>
                </button>
                {filteredItems.length > 0 && (
                  <button type="button" className="btn btn-sm btn-outline-light d-flex align-items-center gap-1" onClick={exportCsv}>
                    <Download size={14} />
                    <span>Exportar CSV</span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        {deleteAlert && (
          <div
            className={`alert alert-${deleteAlert.type} py-2 small d-flex align-items-center gap-2 mb-3`}
            role="alert"
          >
            {deletingSelected && <Loader2 size={15} className="animate-spin flex-shrink-0" />}
            <span>{deleteAlert.text}</span>
          </div>
        )}

        <div className="row g-2 mb-3">
          <div className="col-12 col-md-6">
            <div className="input-group input-group-sm">
              <span className="input-group-text bg-dark border-secondary text-secondary">
                <Search size={14} />
              </span>
              <input
                type="text"
                className="form-control bg-dark border-secondary text-white"
                placeholder="Buscar por QID, título ou mensagem de erro..."
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setPage(0);
                }}
              />
            </div>
          </div>
          <div className="col-12 col-md-6">
            <select
              className="form-select form-select-sm bg-dark border-secondary text-white"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(0);
              }}
            >
              <option value="all">Todas as situações não corrigidas ({summary.total.toLocaleString("pt-BR")})</option>
              <option value="failed">Falha / erro técnico ({summary.failed.toLocaleString("pt-BR")})</option>
              <option value="missing_entity">QID / registro ausente ({summary.missing_entity.toLocaleString("pt-BR")})</option>
              <option value="no_title">Sem títulos no Wikidata ({summary.no_title.toLocaleString("pt-BR")})</option>
              <option value="incomplete">Parcial / campo ainda vazio ({summary.incomplete.toLocaleString("pt-BR")})</option>
              <option value="missing_qid">Sem QID válido no catálogo ({summary.missing_qid.toLocaleString("pt-BR")})</option>
              <option value="not_queued">Ainda não enfileirado ({summary.not_queued.toLocaleString("pt-BR")})</option>
              <option value="pending">Pendente na fila ({summary.pending.toLocaleString("pt-BR")})</option>
            </select>
          </div>
        </div>

        {loadingList && unresolved.length === 0 ? (
          <div className="text-center py-4 text-secondary small d-flex align-items-center justify-content-center gap-2">
            <Loader2 size={16} className="animate-spin" /> Carregando produções para investigação...
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="alert alert-success py-2 small mb-0">
            Nenhuma produção encontrada com títulos pendentes ou erros para o filtro selecionado.
          </div>
        ) : (
          <>
            <div className="table-responsive" style={{ maxHeight: 460 }}>
              <table className="table table-dark table-sm table-hover align-middle mb-0">
                <thead style={{ position: "sticky", top: 0, zIndex: 2 }}>
                  <tr>
                    <th style={{ width: 36 }} className="text-center">
                      <input
                        type="checkbox"
                        className="form-check-input"
                        title="Selecionar visíveis da página"
                        checked={
                          visibleItems.filter((i) => i.validQid && i.wikidataid).length > 0 &&
                          visibleItems
                            .filter((i) => i.validQid && i.wikidataid)
                            .every((i) => selectedQids.includes(i.wikidataid))
                        }
                        onChange={toggleSelectAllVisible}
                      />
                    </th>
                    <th>QID / Tipo</th>
                    <th>Campos no catálogo (movies)</th>
                    <th>Retorno Wikidata</th>
                    <th>Situação e motivo do erro</th>
                    <th className="text-end">Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.map((item) => {
                    const meta = STATUS_META[item.queueStatus] || { label: item.queueStatus, badgeClass: "bg-secondary text-white" };
                    const isRetryingRow = retryingQid === item.wikidataid;
                    const isSelected = selectedQids.includes(item.wikidataid);
                    return (
                      <tr key={`${item.id}-${item.wikidataid}`}>
                        <td className="text-center">
                          {item.validQid ? (
                            <input
                              type="checkbox"
                              className="form-check-input"
                              checked={isSelected}
                              onChange={() => toggleSelectOne(item.wikidataid)}
                            />
                          ) : (
                            <span className="text-secondary">—</span>
                          )}
                        </td>
                        <td className="small text-nowrap">
                          {item.validQid ? (
                            <a
                              href={`https://www.wikidata.org/wiki/${item.wikidataid}`}
                              target="_blank"
                              rel="noreferrer"
                              className="text-info fw-bold d-inline-flex align-items-center gap-1"
                            >
                              <span>{item.wikidataid}</span>
                              <ExternalLink size={12} />
                            </a>
                          ) : (
                            <span className="text-danger fw-bold">{item.wikidataid || "(sem QID)"}</span>
                          )}
                          <div className="text-secondary">
                            {[item.type || "—", item.year || ""].filter(Boolean).join(" · ")}
                          </div>
                        </td>
                        <td className="small">
                          <div>
                            <span className="text-secondary">title:</span>{" "}
                            {item.title ? <span className="text-white">{item.title}</span> : <span className="badge bg-danger bg-opacity-75">vazio</span>}
                          </div>
                          <div>
                            <span className="text-secondary">titlept:</span>{" "}
                            {item.titlept ? <span className="text-white">{item.titlept}</span> : <span className="badge bg-danger bg-opacity-75">vazio</span>}
                          </div>
                          <div>
                            <span className="text-secondary">originaltitle:</span>{" "}
                            {item.originaltitle ? (
                              <span className="text-white">{item.originaltitle}</span>
                            ) : (
                              <span className="badge bg-danger bg-opacity-75">vazio</span>
                            )}
                          </div>
                        </td>
                        <td className="small text-secondary">
                          <div>en/mul: <span className="text-light">{item.wikidataEnglishTitle || "—"}</span></div>
                          <div>pt: <span className="text-light">{item.wikidataPortugueseTitle || "—"}</span></div>
                          <div>P1476: <span className="text-light">{item.wikidataOriginalTitle || "—"}</span></div>
                          {item.wikipediaTitle && (
                            <div>
                              Wikipedia:{" "}
                              {item.wikipediaUrl ? (
                                <a
                                  href={item.wikipediaUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-info d-inline-flex align-items-center gap-1"
                                >
                                  <span>{item.wikipediaTitle}</span>
                                  <ExternalLink size={11} />
                                </a>
                              ) : (
                                <span className="text-light">{item.wikipediaTitle}</span>
                              )}
                            </div>
                          )}
                          <div className="d-flex flex-wrap gap-1 mt-1">
                            {item.p1476AddedToWikidata && (
                              <span className="badge bg-success">P1476 adicionada</span>
                            )}
                            {!item.p1476AddedToWikidata && item.usedMulFallback && (
                              <span className="badge bg-info text-dark">mul usado no catálogo</span>
                            )}
                            {item.usedWikiFallback && item.wikipediaSite && (
                              <span className="badge bg-primary">Wikipedia ({item.wikipediaSite})</span>
                            )}
                          </div>
                        </td>
                        <td className="small" style={{ minWidth: 240 }}>
                          <span className={`badge ${meta.badgeClass} mb-1`}>{meta.label}</span>
                          {item.attempts > 0 && <span className="ms-2 text-secondary">({item.attempts} tent.)</span>}
                          <div className="text-warning">{item.reason}</div>
                          {item.lastError && item.lastError !== item.reason && (
                            <div className="text-danger mt-1">{item.lastError}</div>
                          )}
                        </td>
                        <td className="small text-end text-nowrap">
                          {item.validQid ? (
                            <div className="d-inline-flex gap-1">
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-info py-0 px-2 d-inline-flex align-items-center gap-1"
                                disabled={Boolean(retryingQid) || Boolean(pushingQid) || running}
                                onClick={() => void handleRetrySingle(item.wikidataid)}
                                title="Tentar recuperar títulos deste QID agora"
                              >
                                {isRetryingRow ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
                                <span>Reprocessar</span>
                              </button>
                              {!item.hasP1476OnWikidata && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-outline-success py-0 px-2 d-inline-flex align-items-center gap-1"
                                  disabled={Boolean(retryingQid) || Boolean(pushingQid) || !wikidataWrite.canWriteP1476}
                                  onClick={() => void handlePushP1476Single(item.wikidataid)}
                                  title="Adicionar Property:P1476 no Wikidata usando o rótulo 'mul' ou artigo na Wikipedia deste item"
                                >
                                  {pushingQid === item.wikidataid ? (
                                    <Loader2 size={12} className="animate-spin" />
                                  ) : (
                                    <Upload size={12} />
                                  )}
                                  <span>P1476</span>
                                </button>
                              )}
                            </div>
                          ) : (
                            <span className="text-secondary">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {filteredItems.length > PAGE_SIZE && (
              <div className="d-flex justify-content-between align-items-center gap-2 mt-3">
                <span className="small text-secondary">
                  Página {safePage + 1} de {pageCount} · exibindo {visibleItems.length} de {filteredItems.length.toLocaleString("pt-BR")} registros
                </span>
                <div className="d-flex gap-2">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary"
                    disabled={safePage === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-info"
                    disabled={safePage >= pageCount - 1}
                    onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  >
                    Próxima
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
