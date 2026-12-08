import React, { useCallback, useEffect, useState } from 'react';
import { Brain, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { Button } from './ui/button';

interface SavedMemory {
  id: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

interface MemorySettingsSectionProps {
  authToken: string | null;
}

export function MemorySettingsSection({ authToken }: MemorySettingsSectionProps) {
  const [memories, setMemories] = useState<SavedMemory[]>([]);
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadMemories = useCallback(async () => {
    if (!authToken) return;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/memories', {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await response.json() as { memories?: SavedMemory[]; error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not load saved memories.');
      setMemories(data.memories || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load saved memories.');
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  useEffect(() => { void loadMemories(); }, [loadMemories]);

  const saveMemory = async () => {
    const content = draft.trim();
    if (!authToken || !content) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(editingId ? `/api/memories/${encodeURIComponent(editingId)}` : '/api/memories', {
        method: editingId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ content }),
      });
      const data = await response.json() as { memory?: SavedMemory; error?: string };
      if (!response.ok || !data.memory) throw new Error(data.error || 'Could not save memory.');
      setDraft('');
      setEditingId(null);
      await loadMemories();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save memory.');
    } finally {
      setSaving(false);
    }
  };

  const deleteMemory = async (memory: SavedMemory) => {
    if (!authToken || !window.confirm('Delete this saved memory?')) return;
    setError(null);
    try {
      const response = await fetch(`/api/memories/${encodeURIComponent(memory.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(data.error || 'Could not delete memory.');
      setMemories((current) => current.filter((item) => item.id !== memory.id));
      if (editingId === memory.id) {
        setEditingId(null);
        setDraft('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete memory.');
    }
  };

  if (!authToken) {
    return (
      <section className="rounded-2xl border border-zinc-800 bg-[#0b0b0b] p-5">
        <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
          <Brain className="h-4 w-4" /> Account memory
        </div>
        <p className="mt-2 text-sm text-zinc-400">Sign in to save memories to your account and access them across your devices.</p>
      </section>
    );
  }

  return (
    <section className="space-y-4">
      <div className="rounded-2xl border border-zinc-800 bg-[#0b0b0b] p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-black">
            <Brain className="h-5 w-5 text-zinc-200" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-zinc-100">Memory</h3>
            <p className="mt-1 text-sm leading-relaxed text-zinc-400">
              Brilina can remember useful, lasting details from your conversations—such as preferences, ongoing projects, and working conventions. You can review, correct, or delete anything saved here.
            </p>
            <p className="mt-2 text-xs text-zinc-500">Memories are private to your account and remain separate from chat history.</p>
          </div>
          <Button type="button" size="sm" variant="ghost" onClick={() => void loadMemories()} disabled={loading} aria-label="Refresh memories">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-[#0b0b0b] p-4">
        <label htmlFor="memory-content" className="mb-2 block text-xs font-medium text-zinc-300">
          {editingId ? 'Edit memory' : 'Save a memory yourself'}
        </label>
        <textarea
          id="memory-content"
          rows={3}
          maxLength={4000}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Example: I prefer concise explanations with practical JavaScript examples."
          className="w-full resize-y rounded-xl border border-zinc-800 bg-black p-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
        />
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className="text-[11px] text-zinc-500">{draft.length}/4,000</span>
          <div className="flex gap-2">
            {editingId && <Button type="button" size="sm" variant="ghost" onClick={() => { setEditingId(null); setDraft(''); }}> <X className="mr-1 h-3.5 w-3.5" /> Cancel</Button>}
            <Button type="button" size="sm" onClick={() => void saveMemory()} disabled={!draft.trim() || saving}>
              {editingId ? 'Save changes' : <><Plus className="mr-1 h-3.5 w-3.5" /> Save memory</>}
            </Button>
          </div>
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg border border-red-900/60 bg-red-950/20 px-3 py-2 text-xs text-red-300">{error}</p>}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Saved memories</h3>
          <span className="text-xs tabular-nums text-zinc-500">{memories.length}</span>
        </div>
        {loading && memories.length === 0 ? (
          <p className="py-8 text-center text-sm text-zinc-500">Loading memories…</p>
        ) : memories.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-zinc-800 px-4 py-10 text-center">
            <Brain className="mx-auto h-5 w-5 text-zinc-600" />
            <p className="mt-2 text-sm text-zinc-300">No memories saved yet</p>
            <p className="mt-1 text-xs text-zinc-500">Brilina may save useful details as you work, or you can add one above.</p>
          </div>
        ) : memories.map((memory) => (
          <article key={memory.id} className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4">
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">{memory.content}</p>
            <div className="flex shrink-0 items-center gap-1">
              <button type="button" aria-label="Edit memory" onClick={() => { setEditingId(memory.id); setDraft(memory.content); }} className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-white"><Pencil className="h-3.5 w-3.5" /></button>
              <button type="button" aria-label="Delete memory" onClick={() => void deleteMemory(memory)} className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-red-400"><Trash2 className="h-3.5 w-3.5" /></button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
