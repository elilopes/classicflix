import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Download, Loader2, Pause, Play, ShieldCheck, Square, Trash2 } from "lucide-react";
import { buildAdminRequestInit, hasClientAdminSession } from "../utils/adminAuth";
import { deleteSupabaseMovies } from "../services/supabaseClient";
import type { Movie } from "../types";

type AuditResult = {
  wikidataid: string;
  catalogTitle: string;
  catalogOriginalTitle: string;
  catalogTitlePt: string;
  entityExists: boolean;
  wikidataLabelEn: string;
  wikidataLabelPt: string;
  titleP1476: string[];
  p31Qids: string[];
  p6216Qids: string[];
  p793Qids: string[];
  lostFilm: boolean;
  visualProduction: boolean;
  publicDomain: boolean;
  titleMatchesP1476: boolean | null;
  titleMatchesLabel: boolean | null;
  classification: string;
  error?: string;
};

const VISUAL_INSTANCE_QIDS = new Set([
  "Q11424", "Q24862", "Q506240", "Q15416", "Q21191270", "Q226730",
  "Q20667187", "Q17517379", "Q202866", "Q5398426", "Q24856",
  "Q917641", "Q1259759",
]);
const DOCUMENTARY_GENRE_QID = "Q93204";
const PUBLIC_DOMAIN_QID = "Q19652";
const LOST_FILM_QID = "Q1268687";

const normalize = (value: string) =>
  value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLocaleLowerCase().replace(/\s+/g, " ");

const claimEntityIds = (claims: any, property: string): string[] =>
  (claims?.[property] || [])
    .map((claim: any) => claim?.mainsnak?.datavalue?.value?.id)
    .filter((value: unknown): value is string => typeof value === "string");

const titleClaims = (claims: any): string[] =>
  (claims?.P1476 || [])
    .map((claim: any) => claim?.mainsnak?.datavalue?.value)
    .filter((value: any) => value && typeof value.text === "string")
    .map((value: any) => value.text);

function classifyEntity(qid: string, entity: any, catalogTitle: string, catalogOriginalTitle: string, catalogTitlePt: string): AuditResult {
  const exists = Boolean(entity && !entity.missing && entity.id === qid);
  if (!exists) {
    return {
      wikidataid: qid, catalogTitle, catalogOriginalTitle, catalogTitlePt, entityExists: false, wikidataLabelEn: "", wikidataLabelPt: "",
      titleP1476: [], p31Qids: [], p6216Qids: [], p793Qids: [], lostFilm: false, visualProduction: false, publicDomain: false,
      titleMatchesP1476: null, titleMatchesLabel: null, classification: "invalid_qid", error: "QID não encontrado no Wikidata.",
    };
  }

  const claims = entity.claims || {};
  const p31Qids = claimEntityIds(claims, "P31");
  const p6216Qids = claimEntityIds(claims, "P6216");
  const p793Qids = claimEntityIds(claims, "P793");
  const lostFilm = p793Qids.includes(LOST_FILM_QID);
  const genres = claimEntityIds(claims, "P136");
  const titleP1476 = titleClaims(claims);
  const labelEn = entity.labels?.en?.value || "";
  const labelPt = entity.labels?.pt?.value || "";
  const documentaryFilm = p31Qids.includes("Q11424") && genres.includes(DOCUMENTARY_GENRE_QID);
  const visualProduction = p31Qids.some((id) => VISUAL_INSTANCE_QIDS.has(id)) || documentaryFilm;
  const publicDomain = p6216Qids.includes(PUBLIC_DOMAIN_QID);
  // P1476 is compared only with originaltitle; labels are compared with their matching language columns.
  const normalizedOriginal = normalize(catalogOriginalTitle || "");
  const titleMatchesP1476 = titleP1476.length && normalizedOriginal
    ? titleP1476.some((title) => normalize(title) === normalizedOriginal)
    : null;
  const labelComparisons: boolean[] = [];
  if (labelEn && catalogTitle) labelComparisons.push(normalize(labelEn) === normalize(catalogTitle));
  if (labelPt && catalogTitlePt) labelComparisons.push(normalize(labelPt) === normalize(catalogTitlePt));
  const titleMatchesLabel = labelComparisons.length ? labelComparisons.some(Boolean) : null;

  let classification = "valid_visual_public_domain";
  if (lostFilm) classification = "lost_film";
  else if (!visualProduction) classification = p31Qids.length ? "not_visual_production" : "missing_instance";
  else if (!p6216Qids.length) classification = "missing_copyright_status";
  else if (!publicDomain) classification = "not_public_domain";
  else if (titleMatchesP1476 === false) classification = "title_mismatch";
  else if (!titleP1476.length) classification = "missing_title_property";
  else if (!normalizedOriginal) classification = "missing_catalog_originaltitle";

  return {
    wikidataid: qid, catalogTitle, catalogOriginalTitle, catalogTitlePt, entityExists: true, wikidataLabelEn: labelEn, wikidataLabelPt: labelPt,
    titleP1476, p31Qids, p6216Qids, p793Qids, lostFilm, visualProduction, publicDomain,
    titleMatchesP1476, titleMatchesLabel, classification,
  };
}

const classificationLabel: Record<string, string> = {
  valid_visual_public_domain: "Produção visual em domínio público",
  lost_film: "Lost film (P793 = Q1268687)",
  missing_qid: "QID ausente",
  invalid_qid: "QID inválido (formato incorreto ou não encontrado)",
  not_visual_production: "Não é produção visual aceita",
  missing_instance: "Sem instância P31",
  missing_copyright_status: "Sem situação P6216",
  not_public_domain: "Não está classificada como domínio público",
  title_mismatch: "Título divergente de P1476",
  missing_title_property: "Sem propriedade P1476",
  missing_catalog_originaltitle: "P1476 existe, mas originaltitle está vazio",
  api_error: "Erro na consulta",
};

const DELETABLE_CLASSIFICATIONS = new Set(["not_visual_production", "missing_instance"]);

const matchesAuditFilter = (item: AuditResult, filter: string): boolean => {
  if (filter === "all") return true;
  if (filter === "missing_qid") return item.classification === "missing_qid";
  if (filter === "invalid_qid") return item.classification === "invalid_qid";
  if (filter === "lost_film") return item.lostFilm;
  if (filter === "api_error") return item.classification === "api_error";
  if (filter === "missing_instance") return item.entityExists && item.p31Qids.length === 0;
  if (filter === "not_visual_production") return item.entityExists && item.p31Qids.length > 0 && !item.visualProduction;
  if (filter === "missing_copyright_status") return item.entityExists && item.p6216Qids.length === 0;
  if (filter === "not_public_domain") return item.entityExists && item.p6216Qids.length > 0 && !item.publicDomain;
  if (filter === "title_mismatch") return item.entityExists && item.titleMatchesP1476 === false;
  if (filter === "missing_title_property") return item.entityExists && item.titleP1476.length === 0;
  if (filter === "missing_catalog_originaltitle") return item.entityExists && item.titleP1476.length > 0 && !item.catalogOriginalTitle.trim();
  return item.classification === filter;
};

interface Props {
  movies: Movie[];
  onRefresh?: () => void;
}

export const WikidataCatalogAudit: React.FC<Props> = ({ movies, onRefresh }) => {
  const [results, setResults] = useState<AuditResult[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [runningAuditFilter, setRunningAuditFilter] = useState<string | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  const [progress, setProgress] = useState({ checked: 0, total: 0 });
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [confirmDeleteQid, setConfirmDeleteQid] = useState<string | null>(null);
  const [deletingQid, setDeletingQid] = useState<string | null>(null);
  const [selectedQids, setSelectedQids] = useState<Set<string>>(new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [filter, setFilter] = useState("all");
  const [auditFilter, setAuditFilter] = useState("all");
  const [lostFilmUpdatedCount, setLostFilmUpdatedCount] = useState(0);
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 100;
  const pauseRef = useRef(false);
  const cancelRef = useRef(false);
  const activeRequestRef = useRef<AbortController | null>(null);

  useEffect(() => () => { cancelRef.current = true; }, []);

  const candidates = useMemo(() => {
    const seen = new Set<string>();
    return movies.flatMap((movie: any, index: number) => {
      const qid = String(movie.wikidataId || movie.wikidataid || "").trim().toUpperCase();
      const valid = /^Q[1-9]\d*$/.test(qid);
      const identity = valid ? qid : `invalid:${movie.id || index}`;
      if (seen.has(identity)) return [];
      seen.add(identity);
      return [{ qid, title: String(movie.title || ""), originalTitle: String(movie.originalTitle || movie.originaltitle || ""), titlePt: String(movie.titlePt || movie.titlept || ""), valid, qidStatus: !qid ? "missing_qid" : valid ? "valid" : "invalid_qid" }];
    });
  }, [movies]);

  const summary = useMemo(() => ({
    valid: results.filter((item) => item.classification === "valid_visual_public_domain").length,
    invalidType: results.filter((item) => ["not_visual_production", "missing_instance"].includes(item.classification)).length,
    nonPublic: results.filter((item) => ["not_public_domain", "missing_copyright_status"].includes(item.classification)).length,
    titleIssues: results.filter((item) => item.entityExists && (item.titleMatchesP1476 !== true || item.titleMatchesLabel === false)).length,
    missing: results.filter((item) => item.error === "QID não encontrado no Wikidata.").length,
    invalidFormat: results.filter((item) => item.error === "Formato de QID inválido.").length,
    invalidQid: results.filter((item) => item.classification === "invalid_qid").length,
    errors: results.filter((item) => item.classification === "api_error").length,
  }), [results]);

  const runAudit = async (targetFilter = "all") => {
    if (!hasClientAdminSession()) { setError("Entre com uma conta administradora autorizada para executar a auditoria."); return; }
    if (!candidates.length) { setError("O catálogo não possui registros para auditar."); return; }

    setRunningAuditFilter(targetFilter);
    setIsRunning(true);
    setIsPaused(false);
    setError("");
    setStatusMessage("");
    setLostFilmUpdatedCount(0);
    setConfirmDeleteQid(null);
    setResults([]);
    setPage(0);
    setProgress({ checked: 0, total: candidates.length });
    pauseRef.current = false;
    cancelRef.current = false;
    const invalidCandidates = candidates.filter((item) => item.qidStatus !== "valid");
    const validCandidates = candidates.filter((item) => item.qidStatus === "valid");
    const localOnlyFilter = targetFilter === "missing_qid";
    const candidatesToCheck = localOnlyFilter ? [] : validCandidates;
    const invalidToInclude = invalidCandidates.filter((item) => targetFilter === "all" || item.qidStatus === targetFilter);
    const collected: AuditResult[] = invalidToInclude.map((item) => ({
      wikidataid: item.qid || "(vazio)", catalogTitle: item.title, catalogOriginalTitle: item.originalTitle, catalogTitlePt: item.titlePt, entityExists: false,
      wikidataLabelEn: "", wikidataLabelPt: "", titleP1476: [], p31Qids: [], p6216Qids: [], p793Qids: [], lostFilm: false,
      visualProduction: false, publicDomain: false, titleMatchesP1476: null, titleMatchesLabel: null,
      classification: item.qidStatus,
      error: item.qidStatus === "invalid_qid" ? "Formato de QID inválido." : undefined,
    }));
    const initialResults = collected.filter((item) => matchesAuditFilter(item, targetFilter));
    collected.splice(0, collected.length, ...initialResults);
    setResults([...collected]);
    let checkedCount = invalidToInclude.length;
    const auditTotal = localOnlyFilter ? invalidToInclude.length : candidatesToCheck.length + invalidToInclude.length;
    setProgress({ checked: checkedCount, total: auditTotal });
    try {
      if (localOnlyFilter) {
        setStatusMessage("Auditoria de QIDs ausentes concluída. Registros sem identificador foram identificados no catálogo.");
      }
      let transientRetries = 0;
      for (let offset = 0; offset < candidatesToCheck.length; offset += 50) {
        while (pauseRef.current && !cancelRef.current) {
          await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
        if (cancelRef.current) break;
        const batch = candidatesToCheck.slice(offset, offset + 50);
        const batchController = new AbortController();
        activeRequestRef.current = batchController;
        let response: Response;
        try {
          const reqInit = await buildAdminRequestInit({
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ qids: batch.map((item) => item.qid) }),
            signal: batchController.signal,
          });
          response = await fetch("/api/admin/wikidata-catalog-audit/batch", reqInit);
        } finally {
          if (activeRequestRef.current === batchController) activeRequestRef.current = null;
        }
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          if (response.status === 429 || payload.transient) {
            transientRetries += 1;
            if (transientRetries > 8) throw new Error("O Wikidata continuou limitando este lote após várias tentativas. Execute novamente para continuar a auditoria.");
            const exponential = Math.min(60, 2 ** transientRetries * 2);
            const retrySeconds = Math.max(exponential, Number(payload.retryAfter) || 0, 5);
            for (let waited = 0; waited < retrySeconds * 1000 && !cancelRef.current; waited += 250) {
              await new Promise((resolve) => window.setTimeout(resolve, Math.min(250, retrySeconds * 1000 - waited)));
            }
            if (cancelRef.current) break;
            offset -= 50;
            continue;
          }
          throw new Error(payload.error || "Falha ao consultar o Wikidata.");
        }

        if (cancelRef.current) break;
        transientRetries = 0;
        const entities = payload.entities || {};
        const lostFilmQids: string[] = [];
        for (const item of batch) {
          const entity = entities[item.qid];
          try {
            const auditResult = classifyEntity(item.qid, entity, item.title, item.originalTitle, item.titlePt);
            if (auditResult.lostFilm) lostFilmQids.push(item.qid);
            if (matchesAuditFilter(auditResult, targetFilter)) collected.push(auditResult);
          } catch {
            const failedResult: AuditResult = {
              wikidataid: item.qid, catalogTitle: item.title, catalogOriginalTitle: item.originalTitle, catalogTitlePt: item.titlePt, entityExists: Boolean(entity),
              wikidataLabelEn: "", wikidataLabelPt: "", titleP1476: [], p31Qids: [], p6216Qids: [], p793Qids: [], lostFilm: false,
              visualProduction: false, publicDomain: false, titleMatchesP1476: null,
              titleMatchesLabel: null, classification: "api_error", error: "Não foi possível interpretar a entidade.",
            };
            if (matchesAuditFilter(failedResult, targetFilter)) collected.push(failedResult);
          }
        }
        checkedCount += batch.length;
        setResults([...collected]);
        // A atualização do Supabase é exclusiva da auditoria específica Lost film.
        if (!cancelRef.current && targetFilter === "lost_film" && lostFilmQids.length) {
          try {
            const syncController = new AbortController();
            activeRequestRef.current = syncController;
            const syncReqInit = await buildAdminRequestInit({
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ qids: lostFilmQids, auditFilter: targetFilter }),
              signal: syncController.signal,
            });
            const syncResponse = await fetch("/api/admin/wikidata-catalog-audit/lost-films/sync", syncReqInit);
            if (activeRequestRef.current === syncController) activeRequestRef.current = null;
            const syncPayload = await syncResponse.json().catch(() => ({}));
            if (!syncResponse.ok) throw new Error(syncPayload.error || "Falha ao atualizar o tipo lost film no Supabase.");
            setLostFilmUpdatedCount((count) => count + Number(syncPayload.updated || 0));
            setStatusMessage(Number(syncPayload.updated || 0) + " produção(ões) atualizada(s) com type = lost film no Supabase.");
            if (Number(syncPayload.updated || 0) > 0) onRefresh?.();
          } catch (syncError: any) {
            if (!cancelRef.current) {
              setError("Foram encontrados registros lost film no Wikidata, mas não foi possível atualizar movies.type no Supabase: " + (syncError?.message || String(syncError)));
            }
          } finally {
            activeRequestRef.current = null;
          }
        }
        setProgress({ checked: checkedCount, total: auditTotal });
        for (let waited = 0; waited < 1100 && !cancelRef.current; waited += 100) {
          await new Promise((resolve) => window.setTimeout(resolve, 100));
        }
        if (cancelRef.current) break;
      }
      if (cancelRef.current) {
        setStatusMessage("Auditoria cancelada. Os resultados dos lotes já concluídos foram preservados.");
      } else if (collected.length === 0) {
        setStatusMessage("Auditoria específica concluída: nenhum registro corresponde à situação selecionada.");
      }
    } catch (caught: any) {
      if (cancelRef.current || caught?.name === "AbortError") {
        setStatusMessage("Auditoria cancelada. Os resultados dos lotes já concluídos foram preservados.");
      } else {
        setError(caught?.message || String(caught));
      }
    } finally {
      activeRequestRef.current = null;
      setIsRunning(false);
      setRunningAuditFilter(null);
      setIsPaused(false);
      pauseRef.current = false;
      cancelRef.current = false;
    }
  };

  const exportCsv = () => {
    const columns = ["wikidataid", "catalogTitle", "classification", "wikidataLabelEn", "wikidataLabelPt",
      "titleP1476", "p31Qids", "p6216Qids", "p793Qids", "lostFilm", "visualProduction", "publicDomain", "titleMatchesP1476", "titleMatchesLabel"];
    const quote = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csv = [columns.join(","), ...results.map((item) => columns.map((key) => {
      const value = (item as any)[key];
      return quote(Array.isArray(value) ? value.join("|") : value);
    }).join(","))].join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "classicflix-wikidata-catalog-audit.csv";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const handleDeleteRecord = async (qid: string) => {
    if (!hasClientAdminSession()) {
      setError("Entre com uma conta administradora autorizada para excluir registros do catálogo.");
      return;
    }

    setDeletingQid(qid);
    setError("");
    setStatusMessage("");
    try {
      const reqInit = await buildAdminRequestInit({ method: "DELETE" });
      const response = await fetch(`/api/admin/wikidata-catalog-audit/movies/${encodeURIComponent(qid)}`, reqInit);
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        if (response.status === 503) {
          await deleteSupabaseMovies([qid]);
        } else {
          throw new Error(payload?.error || `Falha ao excluir o registro ${qid}.`);
        }
      }

      setResults((prev) => prev.filter((item) => item.wikidataid !== qid));
      setConfirmDeleteQid(null);
      setStatusMessage(`Registro ${qid} excluído do catálogo com sucesso.`);
      onRefresh?.();
    } catch (err: any) {
      setError(err?.message || `Erro ao excluir o registro ${qid}.`);
    } finally {
      setDeletingQid(null);
    }
  };

  const handleBatchDelete = async (qids: string[]) => {
    if (!hasClientAdminSession()) {
      setError("Entre com uma conta administradora autorizada para excluir registros do catálogo.");
      return;
    }

    setDeletingQid("batch");
    setError("");
    setStatusMessage("");
    try {
      const reqInit = await buildAdminRequestInit({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qids }),
      });
      const response = await fetch("/api/admin/wikidata-catalog-audit/movies/batch-delete", reqInit);
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        if (response.status === 503) {
          await deleteSupabaseMovies(qids);
        } else {
          throw new Error(payload?.error || "Falha ao excluir os registros selecionados.");
        }
      }

      setResults((prev) => prev.filter((item) => !qids.includes(item.wikidataid)));
      setSelectedQids(new Set());
      setConfirmBatchDelete(false);
      setStatusMessage(`${qids.length} registro(s) excluído(s) do catálogo com sucesso.`);
      onRefresh?.();
    } catch (err: any) {
      setError(err?.message || "Erro ao excluir registros em lote.");
    } finally {
      setDeletingQid(null);
    }
  };

  const filteredResults = results.filter((item) => matchesAuditFilter(item, filter));
  const pageCount = Math.max(1, Math.ceil(filteredResults.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const visibleResults = filteredResults.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  return (
    <div className="d-flex flex-column gap-3">
      <div className="card bg-black border-secondary p-3">
        <h6 className="text-info fw-bold d-flex align-items-center gap-2 mb-2">
          <ShieldCheck size={18} /> Auditoria e revalidação do catálogo
        </h6>
        <p className="small text-secondary mb-2">
          Reconsulta os QIDs do Supabase no Wikidata e confere P31 (instância), P6216 (situação dos direitos autorais),
          P1476 (título) e labels. Registros classificados como &quot;Não é produção visual aceita&quot; ou &quot;Sem instância P31&quot; exibem opção individual para exclusão.
        </p>
        <div className="small text-secondary mb-3">
          {candidates.length.toLocaleString("pt-BR")} registros encontrados no catálogo carregado. Consulta em lotes de 50 entidades.
        </div>
        <div className="mb-3">
          <label htmlFor="wikidata-audit-filter" className="form-label small text-secondary mb-1">
            Tipo de auditoria
          </label>
          <select
            id="wikidata-audit-filter"
            className="form-select form-select-sm bg-dark border-secondary text-white"
            style={{ maxWidth: 420 }}
            value={auditFilter}
            onChange={(event) => setAuditFilter(event.target.value)}
            disabled={isRunning}
          >
            <option value="all">Auditoria completa (todas as verificações)</option>
            {Object.entries(classificationLabel).map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
          <div className="form-text text-secondary">
            A auditoria específica apresenta somente os registros que correspondem à situação selecionada.
            QID ausente e formato inválido são detectados no catálogo; QIDs válidos são consultados no Wikidata. Produções com P793 = Q1268687 são preservadas; movies.type só é atualizado ao executar o filtro específico Lost film.
          </div>
        </div>
        <div className="d-flex flex-wrap gap-2">
          <button className="btn btn-info fw-bold d-flex align-items-center gap-2" onClick={() => { setFilter("all"); void runAudit("all"); }} disabled={isRunning}>
            {isRunning && runningAuditFilter === "all" ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
            {isRunning && runningAuditFilter === "all" ? "Auditoria completa em andamento…" : results.length ? "Executar auditoria novamente" : "Iniciar auditoria completa"}
          </button>
          <button
            className="btn btn-outline-info fw-bold d-flex align-items-center gap-2"
            onClick={() => { setFilter(auditFilter); void runAudit(auditFilter); }}
            disabled={isRunning || auditFilter === "all"}
            title={auditFilter === "all" ? "Selecione uma situação específica" : "Executar somente a verificação selecionada"}
          >
            {isRunning && runningAuditFilter !== null && runningAuditFilter !== "all" ? <Loader2 size={16} className="animate-spin" /> : <ShieldCheck size={16} />}
            {isRunning && runningAuditFilter !== null && runningAuditFilter !== "all"
              ? `Auditando: ${classificationLabel[runningAuditFilter] || runningAuditFilter}`
              : "Auditar situação selecionada"}
          </button>
          {isRunning && (
            <>
              <button className="btn btn-outline-warning d-flex align-items-center gap-2" onClick={() => {
                pauseRef.current = !pauseRef.current; setIsPaused(pauseRef.current);
              }}>
                <Pause size={16} /> {isPaused ? "Continuar" : "Pausar"}
              </button>
              <button className="btn btn-outline-danger d-flex align-items-center gap-2" onClick={() => {
                cancelRef.current = true;
                pauseRef.current = false;
                setIsPaused(false);
                activeRequestRef.current?.abort();
                setStatusMessage("Cancelando auditoria e preservando os resultados já coletados…");
              }}>
                <Square size={15} /> Cancelar auditoria
              </button>
            </>
          )}
          {results.length > 0 && (
            <button className="btn btn-outline-light d-flex align-items-center gap-2" onClick={exportCsv}>
              <Download size={16} /> Exportar CSV
            </button>
          )}
        </div>
        {error && <div className="alert alert-danger py-2 small mt-3 mb-0">{error}</div>}
        {statusMessage && <div className="alert alert-success py-2 small mt-3 mb-0">{statusMessage}</div>}
      </div>

      {(isRunning || results.length > 0) && (
        <>
          <div className="card bg-black border-secondary p-3">
            <div className="d-flex justify-content-between small mb-2">
              <span className="text-secondary">Progresso: {progress.checked.toLocaleString("pt-BR")} / {progress.total.toLocaleString("pt-BR")}</span>
              <strong className="text-white">{progress.total ? Math.round(progress.checked / progress.total * 100) : 0}%</strong>
            </div>
            <div className="progress bg-secondary mb-3" style={{ height: 10 }}>
              <div className="progress-bar bg-info" style={{ width: `${progress.total ? progress.checked / progress.total * 100 : 0}%` }} />
            </div>
            <div className="row g-2 text-center">
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-success">{summary.valid}</strong><div className="small text-secondary">PD e audiovisual</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-danger">{summary.invalidType}</strong><div className="small text-secondary">Instância inválida</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-warning">{summary.nonPublic}</strong><div className="small text-secondary">Direitos não PD</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-info">{summary.titleIssues}</strong><div className="small text-secondary">Problemas de título</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-danger">{results.filter((item) => item.classification === "missing_qid").length}</strong><div className="small text-secondary">QID ausente</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-danger">{summary.invalidFormat}</strong><div className="small text-secondary">Formato inválido</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-warning">{summary.missing}</strong><div className="small text-secondary">Não existe no Wikidata</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-info">{results.filter((item) => item.lostFilm).length}</strong><div className="small text-secondary">Lost film encontrado</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-success">{lostFilmUpdatedCount}</strong><div className="small text-secondary">Tipo atualizado no Supabase</div></div></div>
              <div className="col-6 col-md"><div className="border border-secondary rounded p-2"><strong className="text-secondary">{summary.errors}</strong><div className="small text-secondary">Erros</div></div></div>
            </div>
          </div>

          {results.length > 0 && (
            <div className="card bg-black border-secondary p-3">
              <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                <strong className="text-white">Resultados individuais ({filteredResults.length.toLocaleString("pt-BR")})</strong>
                <select className="form-select form-select-sm bg-dark border-secondary text-white" style={{ maxWidth: 290 }}
                  value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }}>
                  <option value="all">Todas as situações</option>
                  {Object.entries(classificationLabel).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </div>

              {selectedQids.size > 0 && (
                <div className="d-flex flex-wrap align-items-center justify-content-between bg-dark border border-secondary rounded p-2 mb-3 gap-2">
                  <span className="small text-white fw-bold">
                    {selectedQids.size} registro(s) selecionado(s)
                  </span>
                  <div className="d-flex align-items-center gap-2">
                    {confirmBatchDelete ? (
                      <div className="d-flex align-items-center gap-1">
                        <span className="small text-warning me-1">Confirmar exclusão de {selectedQids.size} registros?</span>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger py-0 px-2"
                          disabled={deletingQid === "batch"}
                          onClick={() => void handleBatchDelete(Array.from(selectedQids))}
                        >
                          {deletingQid === "batch" ? <Loader2 size={12} className="animate-spin" /> : "Sim, apagar"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-secondary py-0 px-2"
                          disabled={deletingQid === "batch"}
                          onClick={() => setConfirmBatchDelete(false)}
                        >
                          Cancelar
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline-secondary"
                          onClick={() => setSelectedQids(new Set())}
                        >
                          Limpar seleção
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger d-flex align-items-center gap-1"
                          disabled={Boolean(deletingQid)}
                          onClick={() => setConfirmBatchDelete(true)}
                        >
                          <Trash2 size={14} />
                          <span>Apagar selecionados</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="table-responsive" style={{ maxHeight: 520 }}>
                <table className="table table-dark table-sm table-hover align-middle">
                  <thead style={{ position: "sticky", top: 0 }}>
                    <tr>
                      <th style={{ width: 40 }}>
                        <input
                          type="checkbox"
                          className="form-check-input bg-dark border-secondary"
                          checked={filteredResults.length > 0 && filteredResults.every((item) => selectedQids.has(item.wikidataid))}
                          onChange={(e) => {
                            if (e.target.checked) {
                              const next = new Set(selectedQids);
                              filteredResults.forEach((item) => next.add(item.wikidataid));
                              setSelectedQids(next);
                            } else {
                              const next = new Set(selectedQids);
                              filteredResults.forEach((item) => next.delete(item.wikidataid));
                              setSelectedQids(next);
                            }
                          }}
                          title="Selecionar todos os filtrados"
                        />
                      </th>
                      <th>QID / título do catálogo</th><th>Label Wikidata</th><th>P1476</th><th>P31</th><th>P6216</th><th>P793</th><th>Resultado</th><th className="text-end">Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleResults.map((item) => {
                      const canDelete = DELETABLE_CLASSIFICATIONS.has(item.classification);
                      const isConfirming = confirmDeleteQid === item.wikidataid;
                      const isDeletingRow = deletingQid === item.wikidataid;
                      const isSelected = selectedQids.has(item.wikidataid);
                      return (
                        <tr key={item.wikidataid}>
                          <td>
                            <input
                              type="checkbox"
                              className="form-check-input bg-dark border-secondary"
                              checked={isSelected}
                              onChange={(e) => {
                                const next = new Set(selectedQids);
                                if (e.target.checked) next.add(item.wikidataid);
                                else next.delete(item.wikidataid);
                                setSelectedQids(next);
                              }}
                            />
                          </td>
                          <td className="small"><a className="text-info" href={`https://www.wikidata.org/wiki/${item.wikidataid}`} target="_blank" rel="noreferrer">{item.wikidataid}</a><div>{item.catalogTitle || "—"}</div></td>
                          <td className="small">{item.wikidataLabelEn || item.wikidataLabelPt || "—"}<div className="text-secondary">{item.titleMatchesLabel === null ? "Label ausente" : item.titleMatchesLabel ? "Label confere" : "Label diverge"}</div></td>
                          <td className="small">{item.titleP1476.join(" / ") || "—"}<div className="text-secondary">{item.titleMatchesP1476 === null ? "P1476 ausente" : item.titleMatchesP1476 ? "Título confere" : "Título diverge"}</div></td>
                          <td className="small">{item.p31Qids.join(", ") || "—"}<div className="text-secondary">{item.visualProduction ? "Audiovisual" : "Não reconhecida"}</div></td>
                          <td className="small">{item.p6216Qids.join(", ") || "—"}<div className="text-secondary">{item.publicDomain ? "Domínio público" : "Não confirmado"}</div></td>
                          <td className="small">{item.p793Qids.join(", ") || "—"}<div className="text-secondary">{item.lostFilm ? "Lost film" : "Sem lost film"}</div></td>
                          <td className="small">{classificationLabel[item.classification] || item.classification}{item.error && <div className="text-warning">{item.error}</div>}</td>
                          <td className="small text-end text-nowrap">
                            {canDelete ? (
                              isConfirming ? (
                                <div className="d-inline-flex align-items-center gap-1">
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-danger py-0 px-2"
                                    disabled={isDeletingRow}
                                    onClick={() => void handleDeleteRecord(item.wikidataid)}
                                  >
                                    {isDeletingRow ? <Loader2 size={12} className="animate-spin" /> : "Confirmar"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-outline-secondary py-0 px-2"
                                    disabled={isDeletingRow}
                                    onClick={() => setConfirmDeleteQid(null)}
                                  >
                                    Cancelar
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-outline-danger py-0 px-2 d-inline-flex align-items-center gap-1"
                                  disabled={Boolean(deletingQid)}
                                  onClick={() => setConfirmDeleteQid(item.wikidataid)}
                                  title={`Excluir ${item.wikidataid} do catálogo`}
                                >
                                  <Trash2 size={12} />
                                  <span>Excluir</span>
                                </button>
                              )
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
              {filteredResults.length > PAGE_SIZE && (
                <div className="d-flex justify-content-between align-items-center gap-2 mt-3">
                  <span className="small text-secondary">Página {safePage + 1} de {pageCount} · exibindo até {PAGE_SIZE} registros por vez</span>
                  <div className="d-flex gap-2">
                    <button className="btn btn-sm btn-outline-secondary" disabled={safePage === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>Anterior</button>
                    <button className="btn btn-sm btn-outline-info" disabled={safePage >= pageCount - 1} onClick={() => setPage((value) => Math.min(pageCount - 1, value + 1))}>Próxima</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
      <div className="small text-secondary">
        <AlertTriangle size={13} className="me-1" /> A classificação de domínio público exige P6216 = Q19652. Lost films (P793 = Q1268687) são preservados; o campo movies.type só é atualizado para lost film quando a auditoria específica “Lost film” é executada.
      </div>
    </div>
  );
};