import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileUp,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import {
  embedSearchQuery,
  fetchRagSpaces,
  indexKnowledgeDocument,
  triggerRagReindex,
  type EmbeddingSpaceMeta,
  type ReindexJobMeta,
} from '../lib/gemini';
import {
  searchKnowledgeChunks,
  type KnowledgeChunk,
  type VectorSearchHit,
} from '../lib/vectorUtils';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

interface KnowledgeModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chunks: KnowledgeChunk[];
  authToken?: string | null;
  onAddChunks: (newChunks: KnowledgeChunk[]) => void;
  onDeleteDoc: (docId: string) => void;
  onClearAll: () => void;
}

const DEFAULT_FALLBACK_SPACES: EmbeddingSpaceMeta[] = [
  {
    spaceId: 'gemini:gemini-embedding-2:v1:768',
    provider: 'gemini',
    model: 'gemini-embedding-2',
    modelVersion: 'v1',
    dimensions: 768,
    indexVersion: 1,
    label: 'Gemini Embedding 2 (768d — HNSW primary)',
  },
  {
    spaceId: 'gemini:gemini-embedding-2:v1:1536',
    provider: 'gemini',
    model: 'gemini-embedding-2',
    modelVersion: 'v1',
    dimensions: 1536,
    indexVersion: 2,
    label: 'Gemini Embedding 2 High-Res (1536d — alternate space)',
  },
  {
    spaceId: 'cloudflare:@cf/baai/bge-base-en-v1.5:v1:768',
    provider: 'cloudflare',
    model: '@cf/baai/bge-base-en-v1.5',
    modelVersion: 'v1',
    dimensions: 768,
    indexVersion: 1,
    label: 'Cloudflare BGE Base EN v1.5 (768d)',
  },
  {
    spaceId: 'huggingface:BAAI/bge-small-en-v1.5:v1:384',
    provider: 'huggingface',
    model: 'BAAI/bge-small-en-v1.5',
    modelVersion: 'v1',
    dimensions: 384,
    indexVersion: 1,
    label: 'Hugging Face BGE Small EN v1.5 (384d)',
  },
];

export function KnowledgeModal({
  open,
  onOpenChange,
  chunks,
  authToken,
  onAddChunks,
  onDeleteDoc,
  onClearAll,
}: KnowledgeModalProps) {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [indexing, setIndexing] = useState(false);
  const [indexError, setIndexError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<VectorSearchHit[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [supportedSpaces, setSupportedSpaces] = useState<EmbeddingSpaceMeta[]>(
    DEFAULT_FALLBACK_SPACES,
  );
  const [activeSpace, setActiveSpace] = useState<EmbeddingSpaceMeta>(
    DEFAULT_FALLBACK_SPACES[0],
  );
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>(
    DEFAULT_FALLBACK_SPACES[0].spaceId,
  );
  const [reindexOpen, setReindexOpen] = useState(false);
  const [targetReindexSpaceId, setTargetReindexSpaceId] = useState<string>(
    DEFAULT_FALLBACK_SPACES[1].spaceId,
  );
  const [activeJob, setActiveJob] = useState<ReindexJobMeta | null>(null);
  const [reindexBusy, setReindexBusy] = useState(false);
  const [reindexError, setReindexError] = useState<string | null>(null);

  const fileRef = useRef<HTMLInputElement>(null);

  const loadSpaces = async () => {
    try {
      const res = await fetchRagSpaces(authToken);
      if (res.supportedSpaces.length > 0) {
        setSupportedSpaces(res.supportedSpaces);
      }
      if (res.activeSpace) {
        setActiveSpace(res.activeSpace);
        setSelectedSpaceId(res.activeSpace.spaceId);
      }
      if (res.jobs.length > 0) {
        setActiveJob(res.jobs[0]);
      }
    } catch {
      // Keep local defaults if offline
    }
  };

  useEffect(() => {
    if (!open) return;
    void loadSpaces();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, authToken]);

  const groupedDocs = useMemo(() => {
    const map = new Map<
      string,
      { docId: string; title: string; source: string; count: number; spaceId?: string }
    >();
    for (const chunk of chunks) {
      const existing = map.get(chunk.docId);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(chunk.docId, {
          docId: chunk.docId,
          title: chunk.title,
          source: chunk.source,
          count: 1,
          spaceId: chunk.spaceId,
        });
      }
    }
    return Array.from(map.values());
  }, [chunks]);

  const handleIndex = async (
    docTitle: string,
    docContent: string,
    source: KnowledgeChunk['source'],
  ) => {
    if (!docContent.trim()) return;
    setIndexing(true);
    setIndexError(null);
    try {
      const result = await indexKnowledgeDocument({
        title: docTitle.trim() || 'Knowledge Note',
        source,
        content: docContent,
        spaceId: selectedSpaceId,
        authToken,
      });
      onAddChunks(result.chunks);
      setTitle('');
      setContent('');
    } catch (err) {
      setIndexError(
        err instanceof Error ? err.message : 'Failed to process document.',
      );
    } finally {
      setIndexing(false);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (text.trim()) {
        void handleIndex(file.name, text, 'upload');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleSemanticSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    setSearchError(null);
    try {
      const { queryEmbedding, remoteMatches } = await embedSearchQuery(
        searchQuery.trim(),
        authToken,
        selectedSpaceId,
      );
      if (remoteMatches.length > 0) {
        setSearchHits(
          remoteMatches.map((m) => ({
            score: m.similarity,
            chunk: {
              id: m.id,
              docId: m.docId,
              title: m.title,
              source: m.source,
              chunkIndex: m.chunkIndex,
              content: m.content,
              embedding: [],
              createdAt: Date.now(),
            },
          })),
        );
      } else {
        setSearchHits(searchKnowledgeChunks(queryEmbedding, chunks, 5, 0.2));
      }
    } catch (err) {
      setSearchError(
        err instanceof Error ? err.message : 'Document search failed.',
      );
    } finally {
      setSearching(false);
    }
  };

  const handleReindexAction = async (
    action: 'start' | 'step' | 'cutover' | 'rollback',
  ) => {
    if (!authToken) return;
    setReindexBusy(true);
    setReindexError(null);
    try {
      const job = await triggerRagReindex(authToken, {
        action,
        targetSpaceId: action === 'start' ? targetReindexSpaceId : undefined,
        jobId: action !== 'start' ? activeJob?.jobId : undefined,
        batchSize: 10,
      });
      setActiveJob(job);
      if (action === 'cutover' || action === 'rollback') {
        await loadSpaces();
      }
    } catch (err) {
      setReindexError(
        err instanceof Error ? err.message : 'Re-index operation failed.',
      );
    } finally {
      setReindexBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1.5rem)] max-w-2xl max-h-[88vh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Database className="h-5 w-5 text-[#2f7bff]" />
            <span>Project knowledge</span>
          </DialogTitle>
          <DialogDescription>
            Add documents and notes grounded in explicit vector embedding spaces.
          </DialogDescription>
        </DialogHeader>

        <input
          ref={fileRef}
          type="file"
          accept=".txt,.md,.json,.csv,.ts,.tsx,.js,.py"
          onChange={handleFileUpload}
          className="hidden"
        />

        <div className="mt-4 space-y-4">
          {/* Active Embedding Space Indicator & Space Selector */}
          <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-zinc-400">Active index space</span>
              <span className="font-mono tabular-nums text-zinc-200">
                {activeSpace.provider} · {activeSpace.model} ·{' '}
                {activeSpace.dimensions}d
              </span>
            </div>
            <div className="space-y-1">
              <label
                htmlFor="rag-space-select"
                className="block text-[11px] font-medium text-zinc-400"
              >
                Vector space for indexing &amp; search
              </label>
              <select
                id="rag-space-select"
                value={selectedSpaceId}
                onChange={(e) => setSelectedSpaceId(e.target.value)}
                className="h-9 w-full rounded-lg border border-zinc-800 bg-black px-3 text-xs text-white focus:border-zinc-700 focus:outline-none"
              >
                {supportedSpaces.map((s) => (
                  <option key={s.spaceId} value={s.spaceId}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>

            {authToken && (
              <div className="border-t border-zinc-800/80 pt-2">
                <button
                  type="button"
                  onClick={() => setReindexOpen((prev) => !prev)}
                  className="flex items-center gap-1.5 text-xs font-medium text-zinc-300 hover:text-white cursor-pointer"
                >
                  {reindexOpen ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  <span>Resumable Space Re-Index &amp; Cutover</span>
                </button>

                {reindexOpen && (
                  <div className="mt-3 space-y-3 border-t border-zinc-800/80 pt-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <label
                          htmlFor="reindex-target-space"
                          className="block text-[11px] text-zinc-400"
                        >
                          Target embedding space
                        </label>
                        <select
                          id="reindex-target-space"
                          value={targetReindexSpaceId}
                          onChange={(e) => setTargetReindexSpaceId(e.target.value)}
                          className="h-9 w-full rounded-lg border border-zinc-800 bg-black px-2.5 text-xs text-white focus:border-zinc-700 focus:outline-none"
                        >
                          {supportedSpaces.map((s) => (
                            <option key={s.spaceId} value={s.spaceId}>
                              {s.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        disabled={reindexBusy}
                        onClick={() => void handleReindexAction('start')}
                        className="h-9 text-xs whitespace-nowrap shrink-0"
                      >
                        Start Re-Index
                      </Button>
                    </div>

                    {activeJob && (
                      <div className="rounded-lg border border-zinc-800 bg-black p-3 space-y-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-zinc-300">
                            Status: {activeJob.status}
                          </span>
                          <span className="font-mono tabular-nums text-zinc-400">
                            {activeJob.processedChunks}/{activeJob.totalChunks} chunks
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-500 font-mono truncate">
                          {activeJob.sourceSpaceId} → {activeJob.targetSpace.spaceId}
                        </p>
                        {activeJob.errorMessage && (
                          <p className="text-xs text-red-400">{activeJob.errorMessage}</p>
                        )}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={reindexBusy}
                            onClick={() => void handleReindexAction('step')}
                            className="h-8 gap-1 text-xs whitespace-nowrap shrink-0"
                          >
                            <RefreshCw className="h-3 w-3" />
                            <span>Step Batch</span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            disabled={reindexBusy}
                            onClick={() => void handleReindexAction('cutover')}
                            className="h-8 text-xs whitespace-nowrap shrink-0"
                          >
                            Commit Cutover
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={reindexBusy}
                            onClick={() => void handleReindexAction('rollback')}
                            className="h-8 gap-1 text-xs text-zinc-400 hover:text-amber-300 whitespace-nowrap shrink-0"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>Rollback</span>
                          </Button>
                        </div>
                      </div>
                    )}

                    {reindexError && (
                      <p className="text-xs text-red-400">{reindexError}</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Add Document Form */}
          <div className="rounded-xl border border-zinc-800 bg-[#0c0c0c] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-white">
                Add a document
              </h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={indexing}
                onClick={() => fileRef.current?.click()}
                className="gap-1.5 text-xs whitespace-nowrap shrink-0"
              >
                <FileUp className="h-3.5 w-3.5" />
                <span>Upload Text/MD</span>
              </Button>
            </div>

            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Document title (e.g. Cloudflare Deployment Notes)"
              aria-label="Knowledge document title"
              className="h-9 w-full rounded-lg border border-zinc-800 bg-black px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
            />

            <textarea
              rows={3}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste a document or notes you want Brilina to reference..."
              aria-label="Knowledge document content"
              className="w-full rounded-lg border border-zinc-800 bg-black p-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
            />

            {indexError && (
              <p className="text-xs text-red-400">{indexError}</p>
            )}

            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                disabled={indexing || !content.trim()}
                onClick={() => void handleIndex(title, content, 'note')}
                className="gap-1.5 whitespace-nowrap shrink-0"
              >
                {indexing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Processing...</span>
                  </>
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add document</span>
                  </>
                )}
              </Button>
            </div>
          </div>

          {/* Search project knowledge */}
          <div className="rounded-xl border border-zinc-800 bg-[#0c0c0c] p-4 space-y-3">
            <h3 className="text-sm font-medium text-white">
              Search project knowledge
            </h3>
            <form onSubmit={handleSemanticSearch} className="flex gap-2">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search for information across your saved documents..."
                aria-label="Search project knowledge"
                className="h-9 min-w-0 flex-1 rounded-lg border border-zinc-800 bg-black px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                disabled={searching || !searchQuery.trim()}
                className="gap-1.5 whitespace-nowrap shrink-0"
              >
                {searching ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Search className="h-3.5 w-3.5" />
                )}
                <span>Search</span>
              </Button>
            </form>

            {searchError && (
              <p className="text-xs text-red-400">{searchError}</p>
            )}

            {searchHits.length > 0 && (
              <div className="space-y-2 pt-1">
                {searchHits.map((hit) => (
                  <div
                    key={hit.chunk.id}
                    className="rounded-lg border border-zinc-800 bg-black p-3 text-xs"
                  >
                    <div className="flex items-center justify-between text-zinc-400 mb-1">
                      <span className="font-medium text-zinc-200">
                        {hit.chunk.title}
                      </span>
                      <span className="font-mono tabular-nums text-[#5b9bff]">
                        {(hit.score * 100).toFixed(1)}% match
                      </span>
                    </div>
                    <p className="text-zinc-300 line-clamp-3">
                      {hit.chunk.content}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Indexed Documents List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium text-white tabular-nums">
                Saved documents ({groupedDocs.length} docs · {chunks.length}{' '}
                document sections)
              </h3>
              {chunks.length > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  className="text-xs text-red-400 hover:underline cursor-pointer"
                >
                  Clear all documents
                </button>
              )}
            </div>

            {groupedDocs.length === 0 ? (
              <p className="rounded-xl border border-zinc-800/80 bg-[#0b0b0b] p-4 text-center text-xs text-zinc-500">
                No documents indexed yet. Add a note or upload a file above to
                let Brilina reference them in future conversations.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {groupedDocs.map((doc) => (
                  <li
                    key={doc.docId}
                    className="flex items-center justify-between rounded-xl border border-zinc-800 bg-[#0d0d0d] px-3.5 py-2.5 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-zinc-100">
                        {doc.title}
                      </p>
                      <p className="text-xs text-zinc-500 tabular-nums">
                        {doc.source} · {doc.count} sections
                        {doc.spaceId ? ` · ${doc.spaceId}` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${doc.title}`}
                      onClick={() => onDeleteDoc(doc.docId)}
                      className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-red-400 cursor-pointer"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
