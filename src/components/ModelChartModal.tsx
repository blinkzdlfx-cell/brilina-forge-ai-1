import React, { useState } from 'react';
import { BarChart3, Cloud, Cpu } from 'lucide-react';
import {
  AI_MODEL_MATRIX_2026_2028,
  FREE_TIER_STACK_GUIDE,
} from '../lib/modelMatrix';
import { cn } from '../lib/utils';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

interface ModelChartModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeModel: string;
  dbProvider: string;
}

export function ModelChartModal({
  open,
  onOpenChange,
  activeModel,
  dbProvider,
}: ModelChartModalProps) {
  const [tab, setTab] = useState<'models' | 'edge'>('models');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BarChart3 className="h-5 w-5 text-[#2f7bff]" />
            <span>2026–2028 Multi-Provider Model Matrix &amp; Edge Stack</span>
          </DialogTitle>
          <DialogDescription>
            Compare Google Gemini, Groq, Cloudflare Workers AI, and Hugging Face
            models alongside free-tier Cloudflare, Neon, and Supabase limits.
          </DialogDescription>
        </DialogHeader>

        {/* Tabs */}
        <div className="mt-4 flex items-center gap-1 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-1">
          <button
            type="button"
            onClick={() => setTab('models')}
            className={cn(
              'flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
              tab === 'models'
                ? 'bg-zinc-800 text-white'
                : 'text-zinc-400 hover:text-zinc-200',
            )}
          >
            <Cpu className="h-3.5 w-3.5" />
            <span>2026–2028 Model Chart</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('edge')}
            className={cn(
              'flex flex-1 items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
              tab === 'edge'
                ? 'bg-zinc-800 text-white'
                : 'text-zinc-400 hover:text-zinc-200',
            )}
          >
            <Cloud className="h-3.5 w-3.5" />
            <span>Cloudflare · Neon · Supabase Free Tier</span>
          </button>
        </div>

        {tab === 'models' ? (
          <div className="mt-4 space-y-4">
            <div className="overflow-x-auto rounded-xl border border-zinc-800">
              <table className="w-full border-collapse text-left text-xs tabular-nums">
                <thead className="bg-[#141414] text-zinc-300">
                  <tr>
                    <th className="border-b border-zinc-800 px-3 py-2.5 font-semibold">
                      Model &amp; Platform
                    </th>
                    <th className="border-b border-zinc-800 px-3 py-2.5 font-semibold">
                      Context
                    </th>
                    <th className="border-b border-zinc-800 px-3 py-2.5 font-semibold">
                      Speed / Reasoning
                    </th>
                    <th className="border-b border-zinc-800 px-3 py-2.5 font-semibold">
                      Day-to-Day Role &amp; Capabilities
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800 bg-[#090909]">
                  {AI_MODEL_MATRIX_2026_2028.map((entry) => {
                    const isCurrent = entry.id === activeModel;
                    return (
                      <tr key={entry.id} className="hover:bg-zinc-900/40">
                        <td className="px-3 py-3 align-top">
                          <div className="font-mono font-medium text-white">
                            {entry.id}
                          </div>
                          <div className="mt-0.5 text-zinc-400">
                            {entry.provider} · {entry.tier}
                            {isCurrent ? ' · Active' : ''}
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top text-zinc-200 whitespace-nowrap">
                          {entry.contextWindow}
                        </td>
                        <td className="px-3 py-3 align-top min-w-[140px]">
                          <div className="space-y-1.5">
                            <div>
                              <div className="flex justify-between text-[11px] text-zinc-400">
                                <span>Speed</span>
                                <span>{entry.latencyScore}</span>
                              </div>
                              <svg
                                viewBox="0 0 100 6"
                                preserveAspectRatio="none"
                                aria-label={`Speed score ${entry.latencyScore}`}
                                className="mt-0.5 h-1.5 w-full rounded-full bg-zinc-800"
                              >
                                <rect
                                  x="0"
                                  y="0"
                                  width={Math.max(0, Math.min(100, entry.latencyScore))}
                                  height="6"
                                  rx="3"
                                  className="fill-[#2f7bff]"
                                />
                              </svg>
                            </div>
                            <div>
                              <div className="flex justify-between text-[11px] text-zinc-400">
                                <span>Reasoning</span>
                                <span>{entry.reasoningScore}</span>
                              </div>
                              <svg
                                viewBox="0 0 100 6"
                                preserveAspectRatio="none"
                                aria-label={`Reasoning score ${entry.reasoningScore}`}
                                className="mt-0.5 h-1.5 w-full rounded-full bg-zinc-800"
                              >
                                <rect
                                  x="0"
                                  y="0"
                                  width={Math.max(0, Math.min(100, entry.reasoningScore))}
                                  height="6"
                                  rx="3"
                                  className="fill-emerald-500"
                                />
                              </svg>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top text-zinc-300">
                          <p className="text-zinc-200">{entry.primaryRole}</p>
                          <p className="mt-1 text-zinc-500">
                            {entry.capabilities.join(' · ')}
                          </p>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            <p className="text-xs text-zinc-400">
              Current runtime vector/storage provider:{' '}
              <span className="font-mono text-zinc-200">{dbProvider}</span>. Set{' '}
              <span className="font-mono text-zinc-200">DB_PROVIDER</span> and
              connection secrets in your Cloudflare, Neon, or Supabase dashboard
              to switch without rewriting application code.
            </p>

            {FREE_TIER_STACK_GUIDE.map((item) => (
              <div
                key={item.name}
                className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">
                    {item.name}
                  </h3>
                  <span className="text-xs text-[#5b9bff]">
                    {item.freeAllowance}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-zinc-300">
                  <span className="font-medium text-zinc-100">
                    CPU &amp; SSE Strategy:{' '}
                  </span>
                  {item.cpuAndStreamRule}
                </p>
                <p className="text-xs leading-relaxed text-zinc-400">
                  <span className="font-medium text-zinc-200">Best Fit: </span>
                  {item.bestUseInStack}
                </p>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
