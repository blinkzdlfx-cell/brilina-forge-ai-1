import React, { useMemo, useRef, useState } from 'react';
import {
  Database,
  FileUp,
  Loader2,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { embedSearchQuery, indexKnowledgeDocument } from '../lib/gemini';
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
  dbProvider: string;
  authToken?: string | null;
  onAddChunks: (newChunks: KnowledgeChunk[]) => void;
  onDeleteDoc: (docId: string) => void;
  onClearAll: () => void;
}

export function KnowledgeModal({
  open,
  onOpenChange,
  chunks,
  dbProvider,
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

  const fileRef = useRef<HTMLInputElement>(null);

  const groupedDocs = useMemo(() => {
    const map = new Map<
      string,
      { docId: string; title: string; source: string; count: number }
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
        authToken,
      });
      onAddChunks(result.chunks);
      setTitle('');
      setContent('');
    } catch (err) {
      setIndexError(
        err instanceof Error ? err.message : 'Failed to embed document.',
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
        err instanceof Error ? err.message : 'Vector search failed.',
      );
    } finally {
      setSearching(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Database className="h-5 w-5 text-[#2f7bff]" />
            <span>Vector Knowledge Base</span>
          </DialogTitle>
          <DialogDescription>
            Embed documents with gemini-embedding-2 (768-dim) for semantic RAG
            retrieval. Active vector backend: {dbProvider}.
          </DialogDescription>
        </DialogHeader>

        <input
          ref={fileRef}
          type="file"
          accept=".txt,.md,.json,.csv,.ts,.tsx,.js,.py"
          onChange={handleFileUpload}
          className="hidden"
        />

        <div className="mt-4 space-y-5">
          {/* Add Document Form */}
          <div className="rounded-xl border border-zinc-800 bg-[#0c0c0c] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-white">
                Index New Knowledge
              </h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={indexing}
                onClick={() => fileRef.current?.click()}
                className="gap-1.5 text-xs"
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
              placeholder="Paste specifications, documentation, or notes to chunk and embed..."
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
                className="gap-1.5"
              >
                {indexing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Embedding...</span>
                  </>
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" />
                    <span>Embed & Index</span>
                  </>
                )}
              </Button>
            </div>
          </div>

          {/* Semantic Vector Search Test */}
          <div className="rounded-xl border border-zinc-800 bg-[#0c0c0c] p-4 space-y-3">
            <h3 className="text-sm font-medium text-white">
              Test Semantic Vector Search
            </h3>
            <form onSubmit={handleSemanticSearch} className="flex gap-2">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Ask a conceptual query to test cosine similarity..."
                aria-label="Semantic vector search query"
                className="h-9 flex-1 rounded-lg border border-zinc-800 bg-black px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
              />
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                disabled={searching || !searchQuery.trim()}
                className="gap-1.5"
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
              <h3 className="text-sm font-medium text-white">
                Indexed Documents ({groupedDocs.length} docs · {chunks.length}{' '}
                vectors)
              </h3>
              {chunks.length > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  className="text-xs text-red-400 hover:underline cursor-pointer"
                >
                  Clear all vectors
                </button>
              )}
            </div>

            {groupedDocs.length === 0 ? (
              <p className="rounded-xl border border-zinc-800/80 bg-[#0b0b0b] p-4 text-center text-xs text-zinc-500">
                No documents indexed yet. Add a note or upload a file above to
                enable semantic RAG retrieval in chat.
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
                        {doc.source} · {doc.count} chunks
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
