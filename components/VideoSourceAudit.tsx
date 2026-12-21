import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, Loader2, Play, RefreshCw, Search, Video } from 'lucide-react';
import type { Movie } from '../types';
import { fetchSavedMovieVideoUrls, findMovieVideoCandidates, isNoMediaVideoUrl, markMovieAsNoMedia, saveSelectedMovieVideoSource, type VideoSourceCandidate } from '../services/videoSourceService';
import { hasClientAdminSession } from '../utils/adminAuth';
import { VideoPlayer } from './VideoPlayer';

interface Props { movies: Movie[]; onRefresh?: () => void; }
type CandidateMap = Record<string, VideoSourceCandidate[]>;
type StatusMap = Record<string, string>;
const sourceLabel: Record<VideoSourceCandidate['source'], string> = {
  archive: 'Internet Archive', youtube: 'YouTube', vimeo: 'Vimeo', commons: 'Wikimedia Commons',
};
const keyFor = (movie: Movie) => movie.wikidataId || movie.id;

export const VideoSourceAudit: React.FC<Props> = ({ movies, onRefresh }) => {
  const [query, setQuery] = useState('');
  const [onlyMissing, setOnlyMissing] = useState(true);
  const [verificationLimit, setVerificationLimit] = useState(25);
  const [candidates, setCandidates] = useState<CandidateMap>({});
  const [statuses, setStatuses] = useState<StatusMap>({});
  const [searching, setSearching] = useState(false);
  const [current, setCurrent] = useState(0);
  const [total, setTotal] = useState(0);
  const cancelRef = useRef(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [noMediaKeys, setNoMediaKeys] = useState<Record<string, boolean>>({});
  const [savedVideoUrls, setSavedVideoUrls] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ movie: Movie; candidate: VideoSourceCandidate } | null>(null);
  const [manualUrls, setManualUrls] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const targets = useMemo(() => movies.filter(movie => {
    const matchesQuery = !query || [movie.title, movie.originalTitle, movie.titlePt, movie.wikidataId]
      .some(value => String(value || '').toLowerCase().includes(query.toLowerCase()));
    return matchesQuery && !isNoMediaVideoUrl(movie.videoUrl) && !noMediaKeys[keyFor(movie)] && (!onlyMissing || !movie.videoUrl);
  }), [movies, query, onlyMissing, noMediaKeys]);

  const selectedTargets = useMemo(
    () => targets.slice(0, Math.max(1, Math.min(10000, Math.floor(verificationLimit) || 1))),
    [targets, verificationLimit]
  );

  // The button state is based on the persisted Supabase value, not the local Movie object.
  const selectedQidsKey = selectedTargets.map(movie => movie.wikidataId || '').filter(Boolean).join('|');
  useEffect(() => {
    let active = true;
    const qids = selectedTargets.map(movie => movie.wikidataId || '').filter(Boolean);
    if (!qids.length) {
      setSavedVideoUrls({});
      return () => { active = false; };
    }
    void fetchSavedMovieVideoUrls(qids)
      .then(urls => { if (active) setSavedVideoUrls(urls); })
      .catch(err => { if (active) setError(err?.message || 'Não foi possível verificar os links salvos no Supabase.'); });
    return () => { active = false; };
  }, [selectedQidsKey]);

  const searchOne = async (movie: Movie) => {
    if (isNoMediaVideoUrl(movie.videoUrl) || noMediaKeys[keyFor(movie)]) return;
    if (!hasClientAdminSession()) { setError('Entre com a conta administradora para pesquisar fontes de vídeo.'); return; }
    const key = keyFor(movie);
    setError(''); setNotice(''); setStatuses(prev => ({ ...prev, [key]: 'Verificando primeiro o Wikimedia Commons pelo QID do Wikidata…' }));
    try {
      const found = await findMovieVideoCandidates(movie);
      setCandidates(prev => ({ ...prev, [key]: found }));
      setStatuses(prev => ({ ...prev, [key]: found.length ? `${found.length} fonte(s) encontrada(s). Nenhuma foi salva automaticamente.` : 'Nenhuma fonte reproduzível encontrada.' }));
    } catch (err: any) {
      setStatuses(prev => ({ ...prev, [key]: 'Falha na busca.' }));
      setError(err?.message || `Falha ao pesquisar ${movie.title}.`);
    }
  };

  const searchCatalog = async () => {
    if (!hasClientAdminSession()) { setError('Entre com a conta administradora para pesquisar fontes de vídeo.'); return; }
    if (!selectedTargets.length) { setNotice('Não há produções correspondentes aos filtros atuais.'); return; }
    setSearching(true); cancelRef.current = false; setError(''); setNotice('');
    setCurrent(0); setTotal(selectedTargets.length);
    let foundCount = 0;
    let scannedCount = 0;
    try {
      for (const movie of selectedTargets) {
        if (cancelRef.current) break;
        if (isNoMediaVideoUrl(movie.videoUrl) || noMediaKeys[keyFor(movie)]) continue;
        const key = keyFor(movie);
        setStatuses(prev => ({ ...prev, [key]: 'Pesquisando…' }));
        try {
          const found = await findMovieVideoCandidates(movie);
          setCandidates(prev => ({ ...prev, [key]: found }));
          setStatuses(prev => ({ ...prev, [key]: found.length ? `${found.length} fonte(s) candidata(s)` : 'Nenhuma fonte encontrada' }));
          if (found.length) foundCount++;
        } catch {
          setStatuses(prev => ({ ...prev, [key]: 'Erro ao consultar fontes' }));
        }
        scannedCount++;
        setCurrent(value => value + 1);
        await new Promise(resolve => window.setTimeout(resolve, 250));
      }
      setNotice(cancelRef.current
        ? `Busca interrompida após ${scannedCount} produção(ões). ${foundCount} produção(ões) têm possíveis fontes; revise e aprove cada link individualmente.`
        : `Busca concluída: ${scannedCount} de ${selectedTargets.length} produção(ões) selecionadas verificadas. ${foundCount} produção(ões) com possíveis fontes. Revise e aprove cada link individualmente.`);
    } finally {
      setSearching(false); cancelRef.current = false;
    }
  };

  const addManualCandidate = (movie: Movie) => {
    const key = keyFor(movie);
    const raw = String(manualUrls[key] || '').trim();
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:') throw new Error('Use um link HTTPS.');
      const host = url.hostname.toLowerCase();
      let source: VideoSourceCandidate['source'] | null = null;
      if (host === 'vimeo.com' || host === 'www.vimeo.com' || host === 'player.vimeo.com') source = 'vimeo';
      else if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'youtu.be') source = 'youtube';
      else if (host === 'archive.org' || host === 'www.archive.org') source = 'archive';
      else if (host === 'commons.wikimedia.org' || host === 'upload.wikimedia.org') source = 'commons';
      if (!source) throw new Error('Informe um link de vídeo de Archive, YouTube, Vimeo ou Wikimedia Commons.');
      const candidate: VideoSourceCandidate = { source, url: url.toString(), title: 'Link informado pelo administrador', confidence: 1 };
      setCandidates(prev => ({ ...prev, [key]: [...(prev[key] || []).filter(item => item.url !== candidate.url), candidate] }));
      setManualUrls(prev => ({ ...prev, [key]: '' }));
      setStatuses(prev => ({ ...prev, [key]: 'Link manual adicionado. Teste no player antes de salvar.' }));
      setError('');
    } catch (err: any) { setError(err?.message || 'Link inválido.'); }
  };

  const markNoMedia = async (movie: Movie) => {
    if (!hasClientAdminSession()) { setError('Sessão administrativa não autorizada.'); return; }
    const key = keyFor(movie);
    setSavingKey(key); setError(''); setNotice('');
    try {
      await markMovieAsNoMedia(movie);
      setNoMediaKeys(prev => ({ ...prev, [key]: true }));
      setCandidates(prev => ({ ...prev, [key]: [] }));
      setStatuses(prev => ({ ...prev, [key]: 'Marcada como no-midia. Nenhuma fonte será pesquisada para esta produção.' }));
      setNotice(`“${movie.title}” foi marcada como no-midia no Supabase e removida da lista.`);
      onRefresh?.();
    } catch (err: any) {
      setError(err?.message || 'Não foi possível salvar a marcação no Supabase.');
    } finally {
      setSavingKey(null);
    }
  };

  const approveCandidate = async (movie: Movie, candidate: VideoSourceCandidate) => {
    if (!hasClientAdminSession()) { setError('Sessão administrativa não autorizada.'); return; }
    const key = keyFor(movie);
    setSavingKey(key); setError(''); setNotice('');
    try {
      await saveSelectedMovieVideoSource(movie, candidate);
      // Re-read the row after the write so the UI only reports "Link salvo"
      // when the database actually returns a non-empty videourl.
      const persisted = await fetchSavedMovieVideoUrls([movie.wikidataId || '']);
      const savedUrl = persisted[String(movie.wikidataId || '').trim().toUpperCase()];
      if (!savedUrl) throw new Error('A gravação foi enviada, mas o Supabase ainda retorna videourl vazio para esta produção.');
      setSavedVideoUrls(prev => ({ ...prev, [String(movie.wikidataId || '').trim().toUpperCase()]: savedUrl }));
      setNotice(`Fonte ${sourceLabel[candidate.source]} salva para “${movie.title}”.`);
      setStatuses(prev => ({ ...prev, [key]: 'Link aprovado e confirmado no Supabase.' }));
      onRefresh?.();
    } catch (err: any) { setError(err?.message || 'Não foi possível salvar o link no Supabase.'); }
    finally { setSavingKey(null); }
  };

  return (
    <div className="d-flex flex-column gap-3">
      <div className="card bg-black border-secondary p-3">
        <div className="d-flex align-items-center gap-2 mb-2">
          <Video className="text-info" size={20} />
          <h5 className="mb-0 text-white">Auditoria de fontes de vídeo</h5>
        </div>
        <p className="small text-secondary mb-3">
          Prioridade: localizar no Wikimedia Commons um arquivo de vídeo vinculado ao QID/Wikidata (propriedade P10) e validar o arquivo reproduzível. Somente quando não houver vídeo válido no Commons, a pesquisa tenta Internet Archive e YouTube. O Vimeo pode ser consultado pela busca oficial e incluído manualmente, pois a busca automática por título exige credencial de API.
          Os resultados são candidatos: o administrador precisa testar e selecionar um link antes de gravá-lo no catálogo.
        </p>
        <div className="d-flex flex-wrap gap-2 align-items-center">
          <input className="form-control form-control-sm bg-dark text-white border-secondary" style={{ maxWidth: 320 }} value={query} onChange={e => setQuery(e.target.value)} placeholder="Pesquisar título ou QID…" />
          <label className="form-check-label small text-secondary d-flex align-items-center gap-2">
            <input className="form-check-input" type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)} />
            Somente produções sem vídeo cadastrado
          </label>
          <label className="small text-secondary d-flex align-items-center gap-2">
            Verificar
            <input
              type="number"
              className="form-control form-control-sm bg-dark text-white border-secondary"
              style={{ width: 92 }}
              min={1}
              max={10000}
              step={1}
              value={verificationLimit}
              disabled={searching}
              onChange={e => setVerificationLimit(Math.max(1, Math.min(10000, Number(e.target.value) || 1)))}
              aria-label="Quantidade máxima de produções a verificar"
            />
            produções
          </label>
          <button type="button" className="btn btn-info btn-sm d-flex align-items-center gap-2" onClick={() => void searchCatalog()} disabled={searching}>
            {searching ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}
            Pesquisar catálogo ({Math.min(targets.length, verificationLimit)})
          </button>
          {searching && <button type="button" className="btn btn-outline-warning btn-sm" onClick={() => { cancelRef.current = true; }}>Cancelar após a produção atual</button>}
        </div>
        {searching && <div className="mt-3">
          <div className="d-flex justify-content-between small text-secondary mb-1"><span>Progresso da busca</span><span>{current}/{total}</span></div>
          <div className="progress" style={{ height: 7 }}><div className="progress-bar bg-info" style={{ width: `${total ? current / total * 100 : 0}%` }} /></div>
        </div>}
      </div>
      {error && <div className="alert alert-danger py-2 small mb-0">{error}</div>}
      {notice && <div className="alert alert-success py-2 small mb-0">{notice}</div>}
      <div className="small text-secondary">Lista limitada às {selectedTargets.length} produção(ões) selecionadas para esta pesquisa (de {targets.length} correspondentes aos filtros). A busca não altera automaticamente o link atualmente cadastrado.</div>
      <div className="d-flex flex-column gap-2" style={{ maxHeight: '58vh', overflowY: 'auto' }}>
        {selectedTargets.map(movie => {
          const key = keyFor(movie);
          const found = candidates[key] || [];
          return <div key={key} className="border border-secondary rounded p-3 bg-dark">
            <div className="d-flex flex-wrap justify-content-between gap-2">
              <div className="min-w-0">
                <div className="fw-bold text-white">{movie.originalTitle || movie.titlePt || movie.title}</div>
                {(movie.title && movie.title !== (movie.originalTitle || movie.titlePt) ) && <div className="small text-secondary">{movie.title}</div>}
                <div className="small text-secondary">{movie.year || 'Ano desconhecido'} · {movie.wikidataId || movie.id}</div>
                {movie.videoUrl && <div className="small text-success text-break mt-1">Vídeo atual: {movie.videoUrl}</div>}
                {statuses[key] && <div className="small text-info mt-1">{statuses[key]}</div>}
              </div>
              <div className="d-flex flex-wrap gap-1 align-self-start">
                <button type="button" className="btn btn-outline-info btn-sm" disabled={searching || savingKey === key} onClick={() => void searchOne(movie)}>
                  <RefreshCw size={14} className="me-1" /> Buscar novamente
                </button>
                <button type="button" className="btn btn-outline-warning btn-sm" disabled={searching || savingKey === key} onClick={() => void markNoMedia(movie)}>
                  {savingKey === key ? <Loader2 size={13} className="animate-spin me-1" /> : null} No midia
                </button>
              </div>
            </div>
            <div className="d-flex flex-wrap gap-2 mt-2">
              <input className="form-control form-control-sm bg-black text-white border-secondary" style={{ minWidth: 240, maxWidth: 480 }} value={manualUrls[key] || ''} onChange={e => setManualUrls(prev => ({ ...prev, [key]: e.target.value }))} placeholder="Ou cole um link Vimeo / vídeo direto…" />
              <button type="button" className="btn btn-outline-light btn-sm" onClick={() => addManualCandidate(movie)}>Adicionar link</button>
              <a className="btn btn-outline-secondary btn-sm" href={`https://vimeo.com/search?q=${encodeURIComponent([movie.originalTitle, movie.title, movie.year].filter(Boolean).join(" "))}`} target="_blank" rel="noreferrer">Pesquisar no Vimeo <ExternalLink size={11} /></a>
            </div>
            {found.length > 0 && <div className="d-flex flex-column gap-2 mt-3">
              {found.map((candidate) => <div key={candidate.url} className="rounded border border-secondary p-2">
                <div className="d-flex flex-wrap align-items-center justify-content-between gap-2">
                  <div className="min-w-0">
                    <span className="badge bg-secondary me-2">{sourceLabel[candidate.source]}</span>
                    <span className="small text-white">{candidate.title}</span>
                    <div className="small text-secondary text-break mt-1">{candidate.url}</div>
                    <div className="d-flex flex-wrap align-items-center gap-3 mt-1">
                      {candidate.pageUrl && <a href={candidate.pageUrl} target="_blank" rel="noreferrer" className="small text-info">Página de origem <ExternalLink size={11} /></a>}
                      {movie.wikidataId && /^Q\d+$/i.test(movie.wikidataId) && <a href={`https://www.wikidata.org/wiki/${encodeURIComponent(movie.wikidataId)}`} target="_blank" rel="noreferrer" className="small text-info">Página no Wikidata <ExternalLink size={11} /></a>}
                    </div>
                  </div>
                  <div className="d-flex flex-wrap gap-1">
                    <button type="button" className="btn btn-sm btn-outline-info" onClick={() => setPreview({ movie, candidate })}><Play size={13} className="me-1" /> Testar no player</button>
                    <button type="button" className={`btn btn-sm ${savedVideoUrls[String(movie.wikidataId || '').trim().toUpperCase()] ? 'btn-outline-success' : 'btn-success'}`} disabled={savingKey === key || Boolean(savedVideoUrls[String(movie.wikidataId || '').trim().toUpperCase()])} onClick={() => void approveCandidate(movie, candidate)}>
                      {savingKey === key ? <Loader2 size={13} className="animate-spin" /> : savedVideoUrls[String(movie.wikidataId || '').trim().toUpperCase()] ? <><CheckCircle2 size={13} className="me-1" /> Link salvo</> : <><CheckCircle2 size={13} className="me-1" /> Selecionar e salvar</>}
                    </button>
                  </div>
                </div>
              </div>)}
            </div>}
          </div>;
        })}
        {selectedTargets.length === 0 && <div className="text-center text-secondary py-4">Nenhuma produção encontrada para os filtros atuais.</div>}
      </div>
      {preview && <VideoPlayer
        src={preview.candidate.url}
        poster={preview.movie.posterUrl || ''}
        title={`${preview.movie.title} · ${sourceLabel[preview.candidate.source]}`}
        id={preview.movie.id}
        wikidataId={preview.movie.wikidataId}
        onClose={() => setPreview(null)}
        isUserLoggedIn={false}
        zIndex={1200}
      />}
    </div>
  );
};
