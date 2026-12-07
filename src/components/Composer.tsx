import React, { useRef, useState } from 'react';
import {
  ArrowUp,
  FileText,
  Image as ImageIcon,
  Mic,
  Plus,
  Square,
  X,
} from 'lucide-react';
import type { AIProviderId, Attachment } from '../lib/types';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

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
  authToken?: string | null;
  conversationId?: string;
  attachments: Attachment[];
  onAttachmentsChange: React.Dispatch<React.SetStateAction<Attachment[]>>;
  onSend: (text: string, attachments: Attachment[]) => void;
  onStop: () => void;
}

export function Composer({
  isStreaming,
  activeProvider,
  authToken,
  conversationId,
  attachments,
  onAttachmentsChange,
  onSend,
  onStop,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [speechNotice, setSpeechNotice] = useState<string | null>(null);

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
                ) : (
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
          placeholder="Message Brilina Forge AI"
          aria-label="Message prompt"
          className="w-full resize-none bg-transparent px-2 py-2 text-[16px] leading-6 text-white placeholder:text-zinc-500 focus:outline-none min-h-11 max-h-36 overflow-y-auto [field-sizing:content]"
        />

        <div className="mt-1 flex items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 items-center gap-2">
            <button type="button" aria-label="Attach files" onClick={() => fileInputRef.current?.click()} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500">
              <Plus className="h-5 w-5" />
            </button>
            <span className="sr-only" aria-live="polite">{speechNotice || ''}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" onClick={handleToggleMic} aria-label={isRecording ? 'Stop recording' : 'Start voice input'} aria-pressed={isRecording} className={cn('flex h-9 w-9 items-center justify-center rounded-full transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500', isRecording ? 'bg-red-500/15 text-red-500 animate-pulse' : 'text-zinc-300 hover:bg-zinc-800 hover:text-white')}><Mic className="h-4 w-4" /></button>
            {isStreaming ? (
              <button type="button" onClick={onStop} aria-label="Stop generating" className="flex h-9 w-9 items-center justify-center rounded-full bg-white text-black transition-colors hover:bg-zinc-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"><Square className="h-3.5 w-3.5 fill-current" /></button>
            ) : (
              <button type="button" onClick={handleSubmit} disabled={!canSend} aria-label="Send message" className="flex h-9 w-9 items-center justify-center rounded-full bg-[#2f7bff] text-white transition-colors hover:bg-[#2566d9] disabled:bg-zinc-800 disabled:text-zinc-500 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2f7bff]"><ArrowUp className="h-4 w-4" /></button>
            )}
          </div>
        </div>
      </div>

      <p className="mt-2 text-center text-xs text-zinc-500">
        Brilina Forge AI can make mistakes. Verify important information.
      </p>

    </div>
  );
}
