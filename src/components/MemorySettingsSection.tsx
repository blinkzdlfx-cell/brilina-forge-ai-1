import React, { useEffect, useState } from 'react';
import { Brain, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Button } from './ui/button';

interface SavedMemory {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

const STORAGE_KEY = 'brilina-forge-saved-memories-v1';

function readMemories(): SavedMemory[] {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') as SavedMemory[];
    return Array.isArray(value) ? value.filter((item) => item && typeof item.id === 'string' && typeof item.content === 'string') : [];
  } catch {
    return [];
  }
}

export function MemorySettingsSection() {
  const [memories, setMemories] = useState<SavedMemory[]>(readMemories);
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(memories));
    } catch {
      // Keep the current session usable if browser storage is unavailable.
    }
  }, [memories]);

  const saveMemory = () => {
    const content = draft.trim();
    if (!content) return;
    const now = Date.now();
    setMemories((current) => editingId
      ? current.map((item) => item.id === editingId ? { ...item, content, updatedAt: now } : item)
      : [{ id: crypto.randomUUID(), content, createdAt: now, updatedAt: now }, ...current]);
    setDraft('');
    setEditingId(null);
  };

  const editMemory = (memory: SavedMemory) => {
    setEditingId(memory.id);
    setDraft(memory.content);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft('');
  };

  return (
    <section className="space-y-4">
      <div className="rounded-xl border border-zinc-800 bg-[#0b0b0b] p-4">
        <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
          <Brain className="h-4 w-4 text-zinc-400" />
          Saved memories
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
          Save details you want Brilina Forge to remember and manage them here. These memories are currently stored in this browser only; account-wide sync and automatic memory suggestions require a server-side memory service.
        </p>
      </div>

      <div className="space-y-2 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5">
        <label htmlFor="memory-content" className="text-xs font-medium text-zinc-300">
          {editingId ? 'Edit memory' : 'Add a memory'}
        </label>
        <textarea
          id="memory-content"
          rows={3}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Example: I prefer concise explanations with practical examples."
          className="w-full resize-y rounded-lg border border-zinc-800 bg-black p-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
        />
        <div className="flex justify-end gap-2">
          {editingId && (
            <Button type="button" size="sm" variant="ghost" onClick={cancelEdit}>
              <X className="mr-1 h-3.5 w-3.5" /> Cancel
            </Button>
          )}
          <Button type="button" size="sm" onClick={saveMemory} disabled={!draft.trim()}>
            {editingId ? 'Save changes' : <><Plus className="mr-1 h-3.5 w-3.5" /> Save memory</>}
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-xs font-medium text-zinc-300">Your memories</p>
          <span className="text-xs text-zinc-500">{memories.length}</span>
        </div>
        {memories.length === 0 ? (
          <p className="rounded-xl border border-dashed border-zinc-800 px-4 py-8 text-center text-xs text-zinc-500">
            No saved memories yet.
          </p>
        ) : memories.map((memory) => (
          <article key={memory.id} className="flex items-start gap-3 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-3.5">
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">{memory.content}</p>
            <div className="flex shrink-0 items-center gap-1">
              <button type="button" aria-label="Edit memory" onClick={() => editMemory(memory)} className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white">
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button type="button" aria-label="Delete memory" onClick={() => setMemories((current) => current.filter((item) => item.id !== memory.id))} className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-red-400">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
