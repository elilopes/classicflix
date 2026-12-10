import React, { useEffect, useState } from "react";
import { auth } from "../firebase";
import { Play, Pause, RefreshCw, Loader2, Languages, ShieldCheck } from "lucide-react";

type Counts = { pending: number; processing: number; completed: number; no_title: number; missing_entity: number; failed: number; total: number };
const EMPTY: Counts = { pending: 0, processing: 0, completed: 0, no_title: 0, missing_entity: 0, failed: 0, total: 0 };

export const WikidataTitleRecovery: React.FC<{ onRefresh?: () => void }> = ({ onRefresh }) => {
  const [job, setJob] = useState<any>(null);
  const [counts, setCounts] = useState<Counts>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const request = async (action: "status" | "start" | "pause" | "resume") => {
    const user = auth.currentUser;
    if (!user) throw new Error("Entre com a conta Google administradora.");
    const token = await user.getIdToken();
    const response = await fetch(`/api/admin/wikidata-title-recovery/${action}`, {
      method: action === "status" ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "Falha na operação de recuperação.");
    if (action === "status") {
      setJob(payload.job || null);
      setCounts(payload.counts || EMPTY);
    } else {
      setMessage(payload.message || "Operação concluída.");
      if (action === "start" || action === "resume") onRefresh?.();
      await request("status");
    }
  };

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const user = auth.currentUser;
        if (!user) return;
        const token = await user.getIdToken();
        const response = await fetch("/api/admin/wikidata-title-recovery/status", { headers: { Authorization: `Bearer ${token}` } });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || "Falha ao consultar status.");
        if (active) { setJob(payload.job || null); setCounts(payload.counts || EMPTY); setError(""); }
      } catch (e: any) { if (active) setError(e?.message || String(e)); }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 8000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  const run = async (action: "start" | "pause" | "resume") => {
    setBusy(true); setError(""); setMessage("");
    try { await request(action); }
    catch (e: any) { setError(e?.message || String(e)); }
    finally { setBusy(false); }
  };

  const done = counts.completed + counts.no_title + counts.missing_entity + counts.failed;
  const percent = counts.total ? Math.min(100, Math.round(done / counts.total * 100)) : 0;
  const running = job?.status === "running" && !job?.paused;

  return (
    <div className="d-flex flex-column gap-3">
      <div className="card bg-black border-secondary p-3">
        <h6 className="text-info fw-bold d-flex align-items-center gap-2"><Languages size={18}/> Recuperação e preenchimento de títulos Wikidata</h6>
        <p className="small text-secondary mb-2">
          Processo independente da Auditoria de divergências. Consulta P1476 e os rótulos em inglês/português.
          Preenche somente campos vazios em public.movies; não substitui títulos já existentes.
        </p>
        <ul className="small text-secondary mb-3">
          <li><strong>originaltitle:</strong> texto exato de P1476, preservando Unicode e idioma original.</li>
          <li><strong>title:</strong> labels.en do Wikidata.</li>
          <li><strong>titlept:</strong> labels.pt; quando ausente, tradução automática para PT-BR a partir do rótulo inglês ou, se necessário, de P1476.</li>
        </ul>
        <div className="d-flex flex-wrap gap-2">
          {!running && job?.status !== "paused" && (
            <button className="btn btn-info fw-bold d-flex align-items-center gap-2" disabled={busy} onClick={() => void run("start")}>
              {busy ? <Loader2 size={16} className="animate-spin"/> : <Play size={16}/>} Iniciar / reprocessar pendentes
            </button>
          )}
          {running && <button className="btn btn-outline-warning d-flex align-items-center gap-2" disabled={busy} onClick={() => void run("pause")}><Pause size={16}/> Pausar após lote</button>}
          {job?.status === "paused" && <button className="btn btn-outline-info d-flex align-items-center gap-2" disabled={busy} onClick={() => void run("resume")}><Play size={16}/> Retomar</button>}
          <button className="btn btn-outline-light d-flex align-items-center gap-2" disabled={busy || running} onClick={() => void run("start")}><RefreshCw size={16}/> Reexaminar campos vazios</button>
        </div>
        {error && <div className="alert alert-danger py-2 small mt-3 mb-0">{error}</div>}
        {message && <div className="alert alert-info py-2 small mt-3 mb-0">{message}</div>}
        {job?.last_error && <div className="alert alert-warning py-2 small mt-3 mb-0">{job.last_error}</div>}
      </div>
      <div className="card bg-black border-secondary p-3">
        <div className="d-flex justify-content-between small mb-2"><span className="text-secondary">Progresso ({done.toLocaleString("pt-BR")} / {counts.total.toLocaleString("pt-BR")})</span><strong>{percent}%</strong></div>
        <div className="progress bg-secondary mb-3" style={{height:10}}><div className="progress-bar bg-info" style={{width:`${percent}%`}}/></div>
        <div className="row g-2 text-center">
          {[
            ["Pendentes",counts.pending,"text-secondary"],["Em processamento",counts.processing,"text-info"],
            ["Concluídos",counts.completed,"text-success"],["Sem títulos no Wikidata",counts.no_title,"text-warning"],
            ["QID/registro ausente",counts.missing_entity,"text-warning"],["Falhas",counts.failed,"text-danger"],
          ].map(([label,value,color]) => <div className="col-6 col-md-4" key={String(label)}><div className="border border-secondary rounded p-2"><strong className={String(color)}>{Number(value).toLocaleString("pt-BR")}</strong><div className="small text-secondary">{label}</div></div></div>)}
        </div>
        <div className="small text-secondary mt-3"><ShieldCheck size={14} className="me-1"/> Atualização protegida no backend, autenticada pela conta administradora. O job e os resultados ficam registrados no Supabase para retomada.</div>
      </div>
    </div>
  );
};
