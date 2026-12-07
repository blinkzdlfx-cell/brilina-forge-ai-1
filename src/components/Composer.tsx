import React, { useRef, useState } from 'react';
import {
  ArrowUp,
  Braces,
  Database,
  FileText,
  FolderGit2,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Link2,
  Mic,
  Plus,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import type { AIProviderId, Attachment } from '../lib/types';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [index: number]: {
        transcript: string;
      };
    };
  };
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export interface ComposerToolOptions {
  useGoogleSearch: boolean;
  useUrlContext: boolean;
  useTools: boolean;
  useVectorRag: boolean;
  jsonMode: boolean;
}

interface ComposerProps {
  isStreaming: boolean;
  activeProvider: AIProviderId;
  githubRepo: string;
  authToken?: string | null;
  conversationId?: string;
  attachments: Attachment[];
  onAttachmentsChange: React.Dispatch<React.SetStateAction<Attachment[]>>;
  toolOptions: ComposerToolOptions;
  knowledgeCount: number;
  onToggleTool: (key: keyof ComposerToolOptions) => void;
  onOpenKnowledge: () => void;
  onOpenGitHubSettings: () => void;
  onSend: (text: string, attachments: Attachment[]) => void;
  onStop: () => void;
}

const DRIVE_TEMPLATES = [
  {
    id: 'drive-q4-roadmap',
    name: 'Brilina Forge Architecture.md',
    content:
      '# Brilina Forge AI Architecture\n- Edge Gateway: Cloudflare Workers Free (10ms CPU limit, TransformStream SSE)\n- Primary DB: Neon Free Postgres + pgvector (HTTP serverless endpoint)\n- Fallback DB: Supabase Free Edge Functions + PostgREST RPC',
  },
  {
    id: 'drive-api-contract',
    name: 'Vector_RAG_Contract.json',
    content:
      '{\n  "embeddingModel": "gemini-embedding-2",\n  "dimensions": 768,\n  "index": "hnsw_vector_cosine_ops",\n  "endpoints": ["/api/chat/stream", "/api/embeddings", "/api/knowledge/search"]\n}',
  },
];

export function Composer({
  isStreaming,
  activeProvider,
  githubRepo,
  authToken,
  conversationId,
  attachments,
  onAttachmentsChange,
  toolOptions,
  knowledgeCount,
  onToggleTool,
  onOpenKnowledge,
  onOpenGitHubSettings,
  onSend,
  onStop,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [speechNotice, setSpeechNotice] = useState<string | null>(null);
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [driveTitle, setDriveTitle] = useState('');
  const [driveContent, setDriveContent] = useState('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const isGemini = activeProvider === 'gemini';
  const canSend =
    !isStreaming && (text.trim().length > 0 || attachments.length > 0);

  const handleSubmit = () => {
    if (!canSend) return;
    if (isRecording && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsRecording(false);
    }
    onSend(text.trim(), attachments);
    setText('');
    onAttachmentsChange([]);
    setSpeechNotice(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handleFileChange = (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: 'file' | 'image',
  ) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const uploadToPrivateStorage = async (
      attId: string,
      payload: {
        fileName: string;
        mimeType: string;
        contentBase64?: string;
        textContent?: string;
      },
    ) => {
      if (!authToken) return;
      try {
        const res = await fetch('/api/storage/upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            ...payload,
            conversationId,
          }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as { storagePath?: string };
        if (data.storagePath) {
          onAttachmentsChange((prev) =>
            prev.map((a) =>
              a.id === attId ? { ...a, storagePath: data.storagePath } : a,
            ),
          );
        }
      } catch {
        // Non-blocking: local context still attaches
      }
    };

    Array.from(files).forEach((file) => {
      const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      if (kind === 'image' || file.type.startsWith('image/')) {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl =
            typeof reader.result === 'string' ? reader.result : undefined;
          onAttachmentsChange((prev) => [
            ...prev,
            {
              id,
              name: file.name,
              mimeType: file.type || 'image/png',
              size: file.size,
              kind: 'image',
              dataUrl,
            },
          ]);
          if (dataUrl) {
            void uploadToPrivateStorage(id, {
              fileName: file.name,
              mimeType: file.type || 'image/png',
              contentBase64: dataUrl,
            });
          }
        };
        reader.readAsDataURL(file);
      } else if (file.type === 'application/pdf') {
        const reader = new FileReader();
        reader.onload = () => {
          const dataUrl =
            typeof reader.result === 'string' ? reader.result : undefined;
          onAttachmentsChange((prev) => [
            ...prev,
            {
              id,
              name: file.name,
              mimeType: file.type,
              size: file.size,
              kind: 'file',
              dataUrl,
            },
          ]);
          if (dataUrl) {
            void uploadToPrivateStorage(id, {
              fileName: file.name,
              mimeType: file.type,
              contentBase64: dataUrl,
            });
          }
        };
        reader.readAsDataURL(file);
      } else {
        const reader = new FileReader();
        reader.onload = () => {
          const textContent =
            typeof reader.result === 'string' ? reader.result : '';
          onAttachmentsChange((prev) => [
            ...prev,
            {
              id,
              name: file.name,
              mimeType: file.type || 'text/plain',
              size: file.size,
              kind: 'file',
              textContent,
            },
          ]);
          void uploadToPrivateStorage(id, {
            fileName: file.name,
            mimeType: file.type || 'text/plain',
            textContent,
          });
        };
        reader.readAsText(file);
      }
    });

    e.target.value = '';
  };

  const handleAttachDriveItem = (name: string, content: string) => {
    const cleanName = name.trim() || 'Drive Document.txt';
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `drive-${Date.now()}`;
    onAttachmentsChange((prev) => [
      ...prev,
      {
        id,
        name: cleanName,
        mimeType: 'text/plain',
        size: new Blob([content]).size,
        kind: 'drive',
        textContent: content,
      },
    ]);
    setDriveTitle('');
    setDriveContent('');
    setDriveModalOpen(false);
  };

  const handleToggleMic = () => {
    setSpeechNotice(null);

    if (isRecording && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsRecording(false);
      return;
    }

    const win = window as unknown as {
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
      SpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SpeechRecognitionCtor =
      win.webkitSpeechRecognition || win.SpeechRecognition;

    if (!SpeechRecognitionCtor) {
      setSpeechNotice('Voice dictation requires a Chromium-based browser.');
      return;
    }

    try {
      const recognition = new SpeechRecognitionCtor();
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.lang = 'en-US';

      recognition.onresult = (event) => {
        let transcript = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          if (event.results[i]?.isFinal) {
            transcript += event.results[i][0]?.transcript || '';
          }
        }
        const cleaned = transcript.trim();
        if (cleaned) {
          setText((prev) => (prev ? `${prev.trimEnd()} ${cleaned}` : cleaned));
        }
      };

      recognition.onerror = () => {
        setIsRecording(false);
      };

      recognition.onend = () => {
        setIsRecording(false);
      };

      recognitionRef.current = recognition;
      recognition.start();
      setIsRecording(true);
    } catch {
      setIsRecording(false);
      setSpeechNotice('Could not start microphone dictation.');
    }
  };

  return (
    <div className="sticky bottom-0 z-20 w-full bg-gradient-to-t from-black via-black/95 to-transparent px-4 pt-2 pb-3">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".txt,.md,.json,.csv,.ts,.tsx,.js,.jsx,.py,.html,.css,.pdf"
        onChange={(e) => handleFileChange(e, 'file')}
        className="hidden"
      />
      <input
        ref={imageInputRef}
        type="file"
        multiple
        accept="image/*"
        onChange={(e) => handleFileChange(e, 'image')}
        className="hidden"
      />

      <div className="max-w-3xl mx-auto rounded-[28px] bg-[#1a1a1a] border border-zinc-800 px-3 py-2.5 shadow-xl">
        {/* Attachment chips */}
        {attachments.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2 px-1.5 pt-0.5">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-200"
              >
                {att.kind === 'image' ? (
                  <ImageIcon className="h-3.5 w-3.5 text-[#2f7bff]" />
                ) : att.kind === 'drive' ? (
                  <HardDrive className="h-3.5 w-3.5 text-[#2f7bff]" />
                ) : att.kind === 'github' ? (
                  <FolderGit2 className="h-3.5 w-3.5 text-[#2f7bff]" />
                ) : (
                  <FileText className="h-3.5 w-3.5 text-zinc-400" />
                )}
                <span className="max-w-[160px] truncate">{att.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${att.name}`}
                  onClick={() =>
                    onAttachmentsChange((prev) =>
                      prev.filter((item) => item.id !== att.id),
                    )
                  }
                  className="rounded-full p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Textarea */}
        <textarea
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            githubRepo
              ? `Ask about ${githubRepo} or anything else...`
              : 'Ask something'
          }
          aria-label="Message prompt"
          className="w-full resize-none bg-transparent px-2 py-2 text-[16px] leading-6 text-white placeholder:text-zinc-500 focus:outline-none min-h-11 max-h-36 overflow-y-auto [field-sizing:content]"
        />

        {/* Controls row */}
        <div className="mt-1 flex items-center justify-between gap-2 px-1">
          {/* Left: Plus dropdown + AI capability toggles */}
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Add attachment"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
                >
                  <Plus className="h-5 w-5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem
                  onSelect={() => fileInputRef.current?.click()}
                >
                  <FileText className="h-4 w-4 text-zinc-400" />
                  <span>Upload File</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => imageInputRef.current?.click()}
                >
                  <ImageIcon className="h-4 w-4 text-zinc-400" />
                  <span>Upload Image</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setDriveModalOpen(true)}>
                  <HardDrive className="h-4 w-4 text-zinc-400" />
                  <span>Add from Drive</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onOpenGitHubSettings}>
                  <FolderGit2 className="h-4 w-4 text-[#2f7bff]" />
                  <span>
                    {githubRepo ? `GitHub (${githubRepo})` : 'Add from GitHub'}
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <button
              type="button"
              disabled={!isGemini}
              title={
                isGemini
                  ? 'Google Search grounding'
                  : 'Google Search requires a Gemini model'
              }
              aria-label="Toggle Google Search grounding"
              aria-pressed={isGemini && toolOptions.useGoogleSearch}
              onClick={() => onToggleTool('useGoogleSearch')}
              className={cn(
                'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors whitespace-nowrap',
                !isGemini
                  ? 'text-zinc-600 cursor-not-allowed opacity-60'
                  : toolOptions.useGoogleSearch
                    ? 'bg-[#2f7bff]/20 text-[#75a8ff] cursor-pointer'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer',
              )}
            >
              <Globe className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Search</span>
            </button>

            <button
              type="button"
              disabled={!isGemini}
              title={
                isGemini
                  ? 'URL Context grounding'
                  : 'URL Context requires a Gemini model'
              }
              aria-label="Toggle URL Context grounding"
              aria-pressed={isGemini && toolOptions.useUrlContext}
              onClick={() => onToggleTool('useUrlContext')}
              className={cn(
                'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors whitespace-nowrap',
                !isGemini
                  ? 'text-zinc-600 cursor-not-allowed opacity-60'
                  : toolOptions.useUrlContext
                    ? 'bg-[#2f7bff]/20 text-[#75a8ff] cursor-pointer'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer',
              )}
            >
              <Link2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">URL</span>
            </button>

            <button
              type="button"
              disabled={!isGemini}
              title={
                isGemini
                  ? 'Agentic function calling (GitHub inspector, Knowledge RAG, Math, Time)'
                  : 'Agent Tools require a Gemini model'
              }
              aria-label="Toggle Agent Tools"
              aria-pressed={isGemini && toolOptions.useTools}
              onClick={() => onToggleTool('useTools')}
              className={cn(
                'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors whitespace-nowrap',
                !isGemini
                  ? 'text-zinc-600 cursor-not-allowed opacity-60'
                  : toolOptions.useTools
                    ? 'bg-[#2f7bff]/20 text-[#75a8ff] cursor-pointer'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer',
              )}
            >
              <Wrench className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Tools</span>
            </button>

            <button
              type="button"
              aria-label="Toggle Vector RAG retrieval"
              aria-pressed={toolOptions.useVectorRag}
              onClick={() => {
                if (knowledgeCount === 0) {
                  onOpenKnowledge();
                } else {
                  onToggleTool('useVectorRag');
                }
              }}
              className={cn(
                'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
                toolOptions.useVectorRag && knowledgeCount > 0
                  ? 'bg-[#2f7bff]/20 text-[#75a8ff]'
                  : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200',
              )}
            >
              <Database className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                RAG{knowledgeCount > 0 ? ` (${knowledgeCount})` : ''}
              </span>
            </button>

            <button
              type="button"
              aria-label="Toggle strict JSON output mode"
              aria-pressed={toolOptions.jsonMode}
              onClick={() => onToggleTool('jsonMode')}
              className={cn(
                'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
                toolOptions.jsonMode
                  ? 'bg-[#2f7bff]/20 text-[#75a8ff]'
                  : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200',
              )}
            >
              <Braces className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">JSON</span>
            </button>

            {speechNotice && (
              <span className="text-xs text-zinc-400 px-2 whitespace-nowrap">
                {speechNotice}
              </span>
            )}
          </div>

          {/* Right: Mic + Send/Stop */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={handleToggleMic}
              aria-label={isRecording ? 'Stop recording' : 'Start voice input'}
              aria-pressed={isRecording}
              className={cn(
                'flex h-9 w-9 items-center justify-center rounded-full transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500',
                isRecording
                  ? 'bg-red-500/15 text-red-500 animate-pulse'
                  : 'text-zinc-300 hover:bg-zinc-800 hover:text-white',
              )}
            >
              <Mic className="h-4 w-4" />
            </button>

            {isStreaming ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop generating"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-white text-black transition-colors hover:bg-zinc-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={!canSend}
                aria-label="Send message"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-[#2f7bff] text-white transition-colors hover:bg-[#2566d9] disabled:bg-zinc-800 disabled:text-zinc-500 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2f7bff]"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      <p className="mt-2 text-center text-xs text-zinc-500">
        Brilina Forge AI can make mistakes. Verify important information.
      </p>

      {/* Drive Picker Modal */}
      <Dialog open={driveModalOpen} onOpenChange={setDriveModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add from Drive</DialogTitle>
            <DialogDescription>
              Select a workspace document or paste content to attach as context.
            </DialogDescription>
          </DialogHeader>

          <div className="mt-4 space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-zinc-400">
                Recent Drive files
              </p>
              <div className="grid grid-cols-1 gap-2">
                {DRIVE_TEMPLATES.map((doc) => (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => handleAttachDriveItem(doc.name, doc.content)}
                    className="flex items-center justify-between rounded-xl border border-zinc-800 bg-[#181818] px-3.5 py-2.5 text-left text-sm text-zinc-200 transition-colors hover:border-zinc-700 hover:bg-zinc-800/70 cursor-pointer"
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <HardDrive className="h-4 w-4 shrink-0 text-[#2f7bff]" />
                      <span className="truncate">{doc.name}</span>
                    </span>
                    <span className="text-xs text-zinc-500">Attach</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="border-t border-zinc-800 pt-4 space-y-2.5">
              <p className="text-xs font-medium text-zinc-400">
                Or paste a Drive doc excerpt
              </p>
              <input
                type="text"
                value={driveTitle}
                onChange={(e) => setDriveTitle(e.target.value)}
                placeholder="Document title (e.g. Product Spec.md)"
                aria-label="Drive document title"
                className="h-9 w-full rounded-xl border border-zinc-800 bg-[#0d0d0d] px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
              />
              <textarea
                rows={4}
                value={driveContent}
                onChange={(e) => setDriveContent(e.target.value)}
                placeholder="Paste document text..."
                aria-label="Drive document content"
                className="w-full rounded-xl border border-zinc-800 bg-[#0d0d0d] p-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setDriveModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={!driveContent.trim()}
                  onClick={() =>
                    handleAttachDriveItem(driveTitle, driveContent)
                  }
                >
                  Attach document
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
