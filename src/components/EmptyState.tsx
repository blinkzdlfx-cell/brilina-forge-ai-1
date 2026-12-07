import React from 'react';
import { Code2, Database, FileJson, Table2 } from 'lucide-react';

interface EmptyStateProps {
  userName: string;
  onSelectPrompt: (prompt: string) => void;
}

const SUGGESTION_CHIPS = [
  {
    id: 'compare-table',
    label: 'Compare Neon vs Supabase free tier',
    prompt:
      'Compare Cloudflare Workers, Neon Serverless Postgres, and Supabase free-tier limits for SSE streaming and pgvector search in a clear Markdown table.',
    icon: Table2,
  },
  {
    id: 'ts-sse',
    label: 'Write a Cloudflare SSE stream handler',
    prompt:
      'Write a clean TypeScript TransformStream handler for Cloudflare Workers that forwards Gemini SSE chunks under the 10ms CPU limit.',
    icon: Code2,
  },
  {
    id: 'json-schema',
    label: 'Generate a pgvector search schema',
    prompt:
      'Return a clean JSON object representing a vector RAG query request and response payload with 768-dimension Gemini embeddings.',
    icon: FileJson,
  },
  {
    id: 'rag-arch',
    label: 'Design a low-latency RAG pipeline',
    prompt:
      'Outline a clean hybrid RAG architecture combining gemini-embedding-2 cosine similarity with Google Search grounding.',
    icon: Database,
  },
] as const;

export function EmptyState({ userName, onSelectPrompt }: EmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 py-12">
      <div className="w-full max-w-2xl text-center">
        <p className="text-xs font-medium tracking-wide text-zinc-500">
          Brilina Forge AI
        </p>
        <h1 className="mt-2 text-balance text-3xl font-semibold tracking-tight text-white sm:text-4xl">
          Hello, {userName}
        </h1>
        <p className="mt-2.5 text-lg text-zinc-400">How can I help you?</p>

        <div className="mt-8 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {SUGGESTION_CHIPS.map((chip) => {
            const Icon = chip.icon;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => onSelectPrompt(chip.prompt)}
                className="flex items-center gap-3 rounded-2xl border border-zinc-800/90 bg-[#111111] px-4 py-3.5 text-left text-sm text-zinc-200 transition-colors duration-150 hover:border-zinc-700 hover:bg-[#191919] hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
              >
                <Icon
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-[#2f7bff]"
                />
                <span className="truncate font-medium">{chip.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
