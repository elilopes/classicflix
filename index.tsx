import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { Buffer } from 'buffer';
import process from 'process';

// 1. Polyfill Node.js globals for browser environments
if (typeof window !== 'undefined') {
  // @ts-ignore
  window.global = window;
  // @ts-ignore
  window.Buffer = Buffer;
  // @ts-ignore
  if (!window.process) {
    window.process = process;
  } else {
    // Merge process.env if it already exists, but keep the full process object
    const existingEnv = window.process.env || {};
    window.process = process;
    window.process.env = { ...process.env, ...existingEnv };
  }
}

// 2. Guard Performance.measure against non-fatal structured-clone / out-of-memory errors
if (typeof window !== 'undefined' && window.performance && typeof window.performance.measure === 'function') {
  const perfAny = window.performance as Performance & { __classicflixMeasurePatched?: boolean };
  if (!perfAny.__classicflixMeasurePatched) {
    const originalMeasure = window.performance.measure.bind(window.performance);
    window.performance.measure = function (
      measureName: string,
      startOrMeasureOptions?: string | PerformanceMeasureOptions,
      endMark?: string
    ) {
      try {
        return originalMeasure(measureName, startOrMeasureOptions, endMark);
      } catch (err: any) {
        const errText = err?.message || String(err || '');
        if (err?.name === 'DataCloneError' || /DataCloneError|cannot be cloned|out of memory/i.test(errText)) {
          if (startOrMeasureOptions && typeof startOrMeasureOptions === 'object' && 'detail' in startOrMeasureOptions) {
            try {
              const { detail: _ignoredDetail, ...restOptions } = startOrMeasureOptions;
              return originalMeasure(measureName, restOptions, endMark);
            } catch {
              return undefined as unknown as PerformanceMeasure;
            }
          }
          return undefined as unknown as PerformanceMeasure;
        }
        throw err;
      }
    };
    perfAny.__classicflixMeasurePatched = true;
  }
}

function isNonFatalPerformanceMeasureError(rawText: string): boolean {
  return /DataCloneError/i.test(rawText) && /measure/i.test(rawText) && /Performance/i.test(rawText);
}

function translateStartupErrorMessage(rawMessage: string): string {
  const text = (rawMessage || '').trim();
  if (!text) return 'Erro desconhecido durante a inicialização.';

  if (isNonFatalPerformanceMeasureError(text) || (/DataCloneError/i.test(text) && /cannot be cloned|out of memory/i.test(text))) {
    return 'Erro de clonagem de memória (DataCloneError): falha ao executar "measure" em "Performance" — os dados não puderam ser clonados por falta de memória.';
  }
  if (/Failed to fetch dynamically imported module|Importing a module script failed/i.test(text)) {
    return 'Falha ao carregar um módulo da aplicação. Verifique sua conexão e recarregue a página.';
  }
  if (/ChunkLoadError|Loading chunk \d+ failed/i.test(text)) {
    return 'Falha ao carregar parte dos arquivos da aplicação. Recarregue a página para atualizar.';
  }
  if (/out of memory/i.test(text)) {
    return 'Memória insuficiente no navegador para processar esta operação.';
  }
  return text;
}

// 3. Global Error Handler for crashes outside React
window.onerror = function(message, source, lineno, colno, error) {
  const rawErrorText = error?.toString() || String(message || 'Erro desconhecido');

  // Do not crash or wipe the UI on non-fatal Performance telemetry DataCloneError
  if (isNonFatalPerformanceMeasureError(rawErrorText)) {
    console.warn('Erro não fatal de telemetria (Performance.measure) ignorado:', rawErrorText);
    return true;
  }

  console.error('Erro crítico de inicialização:', { message, source, lineno, colno, error });

  const root = document.getElementById('root');
  if (root) {
    root.textContent = '';

    const container = document.createElement('div');
    container.style.cssText =
      'background:#141414;color:#fff;min-height:100vh;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:20px;font-family:sans-serif;';

    const heading = document.createElement('h2');
    heading.style.cssText = 'color:#e50914;margin-bottom:8px;';
    heading.textContent = 'Erro Crítico de Carregamento';

    const subtitle = document.createElement('p');
    subtitle.style.cssText = 'color:#ccc;max-width:600px;margin-bottom:16px;';
    subtitle.textContent = 'O aplicativo encontrou um erro crítico durante a inicialização.';

    const codeBox = document.createElement('div');
    codeBox.style.cssText =
      'background:#262626;padding:15px;border-radius:6px;max-width:800px;width:100%;overflow:auto;margin:16px 0;text-align:left;border:1px solid #444;';

    const translatedText = translateStartupErrorMessage(rawErrorText);
    const translatedCode = document.createElement('code');
    translatedCode.style.cssText = 'color:#ff8a8a;display:block;white-space:pre-wrap;word-break:break-word;';
    translatedCode.textContent = translatedText;
    codeBox.appendChild(translatedCode);

    if (translatedText !== rawErrorText) {
      const originalCode = document.createElement('code');
      originalCode.style.cssText =
        'color:#999;display:block;margin-top:8px;font-size:12px;white-space:pre-wrap;word-break:break-word;';
      originalCode.textContent = `Detalhe técnico: ${rawErrorText}`;
      codeBox.appendChild(originalCode);
    }

    const reloadBtn = document.createElement('button');
    reloadBtn.style.cssText =
      'padding:10px 20px;background:#e50914;color:white;border:none;border-radius:4px;cursor:pointer;font-weight:bold;';
    reloadBtn.textContent = 'Recarregar Página';
    reloadBtn.onclick = () => window.location.reload();

    container.appendChild(heading);
    container.appendChild(subtitle);
    container.appendChild(codeBox);
    container.appendChild(reloadBtn);
    root.appendChild(container);
  }
};

interface ErrorBoundaryProps {
  children?: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error("React Error Boundary Caught:", error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      const rawError = this.state.error?.toString() || 'Erro inesperado';
      const translatedError = translateStartupErrorMessage(rawError);

      return (
        <div style={{ 
          height: '100vh', 
          width: '100vw', 
          display: 'flex', 
          flexDirection: 'column', 
          justifyContent: 'center', 
          alignItems: 'center', 
          backgroundColor: '#141414', 
          color: '#fff',
          fontFamily: 'sans-serif',
          textAlign: 'center',
          padding: '20px'
        }}>
          <h1 style={{ color: '#e50914', marginBottom: '1rem' }}>Ops! Algo deu errado.</h1>
          <p style={{ maxWidth: '600px', marginBottom: '2rem', color: '#999' }}>
            A aplicação encontrou um erro inesperado.
          </p>
          <div style={{ 
            background: '#333', 
            padding: '1rem', 
            borderRadius: '4px', 
            marginBottom: '2rem',
            textAlign: 'left',
            maxWidth: '800px',
            overflow: 'auto',
            border: '1px solid #555'
          }}>
            <code style={{ color: '#ff4444', display: 'block', marginBottom: translatedError !== rawError ? '8px' : '0' }}>
              {translatedError}
            </code>
            {translatedError !== rawError && (
              <code style={{ color: '#aaa', display: 'block', fontSize: '12px' }}>
                Detalhe técnico: {rawError}
              </code>
            )}
          </div>
          <button 
            onClick={() => window.location.reload()} 
            style={{
              padding: '10px 20px',
              backgroundColor: '#e50914',
              color: 'white',
              border: 'none',
              borderRadius: '4px',
              cursor: 'pointer',
              fontSize: '16px',
              fontWeight: 'bold'
            }}
          >
            Tentar Novamente
          </button>
        </div>
      );
    }

    // Fix: Explicitly cast 'this' to avoid "Property 'props' does not exist" TS error
    return (this as any).props.children;
  }
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

rootElement.removeAttribute('data-booting');
const root = ReactDOM.createRoot(rootElement);

try {
  root.render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
} catch (e) {
  console.error("Root Render Error:", e);
}