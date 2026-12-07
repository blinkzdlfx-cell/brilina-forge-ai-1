import React, { useMemo, useState } from 'react';
import { Check, Code2, Copy, Download, Eye, X } from 'lucide-react';
import { cn } from '../lib/utils';

export interface ActiveArtifact {
  id: string;
  title: string;
  language: string;
  code: string;
}

interface ArtifactPreviewPaneProps {
  artifact: ActiveArtifact | null;
  onClose: () => void;
}

export function buildArtifactSrcDoc(language: string, code: string): string {
  const lang = language.toLowerCase();
  const trimmed = code.trim();

  if (lang === 'svg' || trimmed.startsWith('<svg')) {
    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #0a0a0a;
        color: #f4f4f5;
        font-family: system-ui, -apple-system, sans-serif;
      }
      svg { max-width: 92%; max-height: 92vh; }
    </style>
  </head>
  <body>${trimmed}</body>
</html>`;
  }

  if (lang === 'css') {
    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      body { background: #0a0a0a; color: #f4f4f5; font-family: system-ui, sans-serif; padding: 24px; }
      ${trimmed}
    </style>
  </head>
  <body>
    <div class="card preview-box">
      <h2>CSS Artifact Preview</h2>
      <p>Your stylesheet rules are active inside this sandboxed canvas.</p>
      <button type="button">Sample Action</button>
    </div>
  </body>
</html>`;
  }

  if (lang === 'javascript' || lang === 'js') {
    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      body { margin: 0; padding: 20px; background: #0a0a0a; color: #e4e4e7; font-family: ui-monospace, monospace; font-size: 13px; }
      pre { white-space: pre-wrap; margin: 0; }
    </style>
  </head>
  <body>
    <div id="app"></div>
    <pre id="console-out"></pre>
    <script>
      const out = document.getElementById('console-out');
      const origLog = console.log;
      console.log = (...args) => {
        out.textContent += args.map(a => typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)).join(' ') + '\\n';
        origLog(...args);
      };
      try {
        ${trimmed}
      } catch (err) {
        out.textContent += 'Error: ' + (err && err.message ? err.message : String(err));
      }
    </script>
  </body>
</html>`;
  }

  // HTML or markup snippets
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed;
  }

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 20px;
        background: #0a0a0a;
        color: #f4f4f5;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
    </style>
  </head>
  <body>
    ${trimmed}
  </body>
</html>`;
}

export function ArtifactPreviewPane({
  artifact,
  onClose,
}: ArtifactPreviewPaneProps) {
  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview');
  const [copied, setCopied] = useState(false);

  const srcDoc = useMemo(() => {
    if (!artifact) return '';
    return buildArtifactSrcDoc(artifact.language, artifact.code);
  }, [artifact]);

  if (!artifact) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(artifact.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownload = () => {
    const html = buildArtifactSrcDoc(artifact.language, artifact.code);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${artifact.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'artifact'}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <aside
      aria-label="Live artifact preview"
      className="fixed inset-0 z-40 flex flex-col border-l border-zinc-900 bg-[#070707] lg:static lg:z-auto lg:w-[46%] lg:min-w-[400px] lg:max-w-[640px]"
    >
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-zinc-900 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex items-center rounded-lg border border-zinc-800 bg-[#0f0f0f] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('preview')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                viewMode === 'preview'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:text-zinc-200',
              )}
            >
              <Eye className="h-3.5 w-3.5" />
              <span>Preview</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('code')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer',
                viewMode === 'code'
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-400 hover:text-zinc-200',
              )}
            >
              <Code2 className="h-3.5 w-3.5" />
              <span>Source</span>
            </button>
          </div>
          <span className="truncate text-xs font-mono text-zinc-400">
            {artifact.language || 'html'}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy artifact code"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-300 hover:bg-zinc-900 hover:text-white cursor-pointer"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">{copied ? 'Copied' : 'Copy'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownload}
            aria-label="Download HTML artifact"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-zinc-300 hover:bg-zinc-900 hover:text-white cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">HTML</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close artifact preview"
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-900 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {viewMode === 'preview' ? (
          /* Strictly sandbox="allow-scripts" (never allow-same-origin) so untrusted code cannot touch session memory */
          <iframe
            title={`Preview: ${artifact.title}`}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            className="h-full w-full border-0 bg-[#0a0a0a]"
          />
        ) : (
          <pre className="h-full overflow-auto p-4 font-mono text-[13px] leading-relaxed text-zinc-200">
            <code>{artifact.code}</code>
          </pre>
        )}
      </div>
    </aside>
  );
}
