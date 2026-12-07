import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  FolderGit2,
  Globe,
  HardDrive,
  Loader2,
  RotateCcw,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  VolumeX,
  Wrench,
} from 'lucide-react';
import {
  stripMarkdownForSpeech,
  tryParsePrettyJson,
} from '../lib/chatUtils';
import { synthesizeGeminiSpeech } from '../lib/gemini';
import type { Message, ToolPart } from '../lib/types';
import { cn } from '../lib/utils';
import type { ActiveArtifact } from './ArtifactPreviewPane';

interface MessageListProps {
  messages: Message[];
  isStreaming: boolean;
  onFeedback: (messageId: string, feedback: 'like' | 'dislike') => void;
  onRegenerate: (assistantMessageId: string) => void;
  onPreviewArtifact?: (artifact: ActiveArtifact) => void;
  bottomRef: React.RefObject<HTMLDivElement | null>;
}

const PREVIEWABLE_LANGUAGES = new Set([
  'html',
  'svg',
  'css',
  'javascript',
  'js',
]);

function isPreviewableBlock(language: string, code: string): boolean {
  const lang = language.toLowerCase();
  if (PREVIEWABLE_LANGUAGES.has(lang)) return true;
  const trimmed = code.trim();
  return /^<(?:!doctype|html|svg|div|section|main|style)/i.test(trimmed);
}

function CodeBlockCard({
  language,
  code,
  onPreview,
}: {
  language: string;
  code: string;
  onPreview?: (artifact: ActiveArtifact) => void;
}) {
  const [copied, setCopied] = useState(false);

  const isJson = language.toLowerCase() === 'json';
  const displayCode = useMemo(() => {
    if (isJson) {
      return tryParsePrettyJson(code) ?? code;
    }
    return code;
  }, [code, isJson]);

  const highlightedHtml = useMemo(() => {
    try {
      if (language && hljs.getLanguage(language)) {
        return hljs.highlight(displayCode, { language }).value;
      }
      return hljs.highlightAuto(displayCode).value;
    } catch {
      return '';
    }
  }, [displayCode, language]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const canPreview = Boolean(onPreview) && isPreviewableBlock(language, displayCode);

  return (
    <div className="my-4 overflow-hidden rounded-xl border border-zinc-800 bg-[#0d0d0d]">
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-[#131313] px-3.5 py-2 text-xs text-zinc-400">
        <span className="flex items-center gap-2 font-mono">
          <FileCode2 aria-hidden="true" className="h-3.5 w-3.5 text-zinc-500" />
          <span>{isJson ? 'JSON' : language || 'code'}</span>
        </span>
        <div className="flex items-center gap-1">
          {canPreview && (
            <button
              type="button"
              onClick={() =>
                onPreview?.({
                  id: `art-${Date.now()}`,
                  title: `${language || 'html'} artifact`,
                  language: language || 'html',
                  code: displayCode,
                })
              }
              aria-label="Preview code artifact"
              className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-[#75a8ff] transition-colors hover:bg-zinc-800 hover:text-white cursor-pointer"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>Preview</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            aria-label={copied ? 'Copied code' : 'Copy code'}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>
      <pre className="overflow-x-auto p-4 text-[13px] leading-relaxed">
        {highlightedHtml ? (
          <code
            className="hljs font-mono"
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <code className="font-mono text-zinc-200">{displayCode}</code>
        )}
      </pre>
    </div>
  );
}

function ToolPartCard({ part }: { part: ToolPart }) {
  const Icon =
    part.kind === 'drive-doc'
      ? HardDrive
      : part.kind === 'vector-rag'
        ? Database
        : part.kind === 'github-repo'
          ? FolderGit2
          : part.kind === 'agent-tool'
            ? Wrench
            : FileText;

  return (
    <div className="mb-3 rounded-xl border border-zinc-800 bg-[#101010] p-3.5">
      <div className="flex items-start gap-2.5">
        <Icon
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-[#2f7bff]"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-zinc-100">
            {part.title}
          </p>
          <p className="mt-0.5 text-xs text-zinc-400">{part.summary}</p>
          {part.metadata && (
            <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-zinc-500 tabular-nums">
              {Object.entries(part.metadata).map(([k, v]) => (
                <span key={k}>
                  {k}: <span className="text-zinc-300">{v}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ThinkingBlock({
  isStreamingEmpty,
  reasoning,
}: {
  isStreamingEmpty: boolean;
  reasoning?: string;
}) {
  const [expanded, setExpanded] = useState(false);

  if (isStreamingEmpty) {
    return (
      <div className="mb-2 flex items-center gap-2.5 py-1 text-sm text-zinc-400">
        <span className="flex items-center gap-1" aria-hidden="true">
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:-0.3s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:-0.15s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400" />
        </span>
        <span>Gathering...</span>
      </div>
    );
  }

  if (!reasoning) return null;

  return (
    <div className="mb-3">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200 cursor-pointer"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
        <span>Reasoning</span>
      </button>
      {expanded && (
        <div className="mt-1.5 rounded-xl border border-zinc-800/90 bg-[#0b0b0b] px-3.5 py-2.5 text-xs leading-relaxed text-zinc-400 whitespace-pre-wrap">
          {reasoning}
        </div>
      )}
    </div>
  );
}

export function MessageList({
  messages,
  isStreaming,
  onFeedback,
  onRegenerate,
  onPreviewArtifact,
  bottomRef,
}: MessageListProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [loadingTtsId, setLoadingTtsId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const stopActiveSpeech = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  };

  useEffect(() => {
    return () => {
      stopActiveSpeech();
    };
  }, []);

  const handleCopyMessage = async (msg: Message) => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedId(msg.id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleSpeak = async (msg: Message) => {
    if (speakingId === msg.id) {
      stopActiveSpeech();
      setSpeakingId(null);
      return;
    }

    stopActiveSpeech();
    const spokenText = stripMarkdownForSpeech(msg.content);
    if (!spokenText) return;

    setLoadingTtsId(msg.id);
    try {
      const { audioBase64, mimeType } = await synthesizeGeminiSpeech(spokenText);
      const audio = new Audio(`data:${mimeType};base64,${audioBase64}`);
      audioRef.current = audio;
      audio.onended = () => {
        setSpeakingId(null);
        audioRef.current = null;
      };
      audio.onerror = () => {
        setSpeakingId(null);
        audioRef.current = null;
      };
      setLoadingTtsId(null);
      setSpeakingId(msg.id);
      await audio.play();
      return;
    } catch {
      setLoadingTtsId(null);
      // Fall back cleanly to browser Web Speech API when Gemini TTS isn't reachable
    }

    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return;
    }

    const utterance = new SpeechSynthesisUtterance(spokenText);
    utterance.onend = () => setSpeakingId(null);
    utterance.onerror = () => setSpeakingId(null);
    setSpeakingId(msg.id);
    window.speechSynthesis.speak(utterance);
  };

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 pb-8">
        {messages.map((msg, index) => {
          const isLast = index === messages.length - 1;
          const isActivelyStreaming =
            isStreaming && isLast && msg.role === 'assistant';

          if (msg.role === 'user') {
            return (
              <div key={msg.id} className="flex justify-end">
                <div className="max-w-[82%] space-y-2">
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-2">
                      {msg.attachments.map((att) =>
                        att.kind === 'image' && att.dataUrl ? (
                          <img
                            key={att.id}
                            src={att.dataUrl}
                            alt={att.name}
                            referrerPolicy="no-referrer"
                            className="max-h-48 rounded-xl border border-zinc-800 object-cover"
                          />
                        ) : (
                          <div
                            key={att.id}
                            className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-[#171717] px-3 py-1.5 text-xs text-zinc-200"
                          >
                            {att.kind === 'drive' ? (
                              <HardDrive className="h-3.5 w-3.5 text-[#2f7bff]" />
                            ) : att.kind === 'github' ? (
                              <FolderGit2 className="h-3.5 w-3.5 text-[#2f7bff]" />
                            ) : (
                              <FileText className="h-3.5 w-3.5 text-zinc-400" />
                            )}
                            <span className="max-w-[180px] truncate">
                              {att.name}
                            </span>
                          </div>
                        ),
                      )}
                    </div>
                  )}
                  {msg.content && (
                    <div className="rounded-[20px] rounded-br-[6px] bg-[#2b2b2b] px-4 py-3 text-[15px] leading-relaxed text-white whitespace-pre-wrap break-words">
                      {msg.content}
                    </div>
                  )}
                </div>
              </div>
            );
          }

          const standaloneJson = !isActivelyStreaming
            ? tryParsePrettyJson(msg.content)
            : null;
          const showThinkingDots =
            isActivelyStreaming && !msg.content && !msg.error;

          return (
            <article
              key={msg.id}
              aria-label="Assistant response"
              className="flex flex-col items-start text-zinc-100"
            >
              {msg.toolParts && msg.toolParts.length > 0 && (
                <div className="w-full">
                  {msg.toolParts.map((part) => (
                    <ToolPartCard key={part.id} part={part} />
                  ))}
                </div>
              )}

              <ThinkingBlock
                isStreamingEmpty={showThinkingDots}
                reasoning={msg.reasoning}
              />

              {msg.error ? (
                <div
                  role="alert"
                  className="flex w-full items-start gap-3 rounded-xl border border-red-900/70 bg-red-950/30 p-4 text-sm text-red-200"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                  <div className="flex-1 space-y-2">
                    <p>{msg.error}</p>
                    <button
                      type="button"
                      onClick={() => onRegenerate(msg.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-800/70 bg-red-950/60 px-3 py-1.5 text-xs font-medium text-red-100 hover:bg-red-900/70 cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Retry</span>
                    </button>
                  </div>
                </div>
              ) : standaloneJson ? (
                <div className="w-full">
                  <CodeBlockCard language="json" code={standaloneJson} />
                </div>
              ) : msg.content ? (
                <div className="w-full text-[15.5px] leading-7 text-zinc-100">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      h1: ({ children }) => (
                        <h1 className="mt-6 mb-3 text-2xl font-semibold tracking-tight text-white first:mt-0">
                          {children}
                        </h1>
                      ),
                      h2: ({ children }) => (
                        <h2 className="mt-5 mb-2.5 text-xl font-semibold tracking-tight text-white first:mt-0">
                          {children}
                        </h2>
                      ),
                      h3: ({ children }) => (
                        <h3 className="mt-4 mb-2 text-lg font-semibold text-white first:mt-0">
                          {children}
                        </h3>
                      ),
                      p: ({ children }) => (
                        <p className="mb-3.5 last:mb-0 text-zinc-200 leading-7">
                          {children}
                        </p>
                      ),
                      ul: ({ children }) => (
                        <ul className="mb-4 list-disc space-y-1.5 pl-6 text-zinc-200">
                          {children}
                        </ul>
                      ),
                      ol: ({ children }) => (
                        <ol className="mb-4 list-decimal space-y-1.5 pl-6 text-zinc-200">
                          {children}
                        </ol>
                      ),
                      li: ({ children }) => (
                        <li className="leading-7">{children}</li>
                      ),
                      blockquote: ({ children }) => (
                        <blockquote className="my-4 rounded-xl border border-zinc-800 bg-[#0d0d0d] px-4 py-3 text-zinc-300">
                          {children}
                        </blockquote>
                      ),
                      a: ({ href, children }) => (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[#5b9bff] underline underline-offset-4 hover:text-[#82b4ff]"
                        >
                          {children}
                        </a>
                      ),
                      hr: () => <hr className="my-5 border-zinc-800" />,
                      table: ({ children }) => (
                        <div className="my-4 overflow-x-auto rounded-xl border border-zinc-800">
                          <table className="w-full border-collapse text-left text-sm tabular-nums">
                            {children}
                          </table>
                        </div>
                      ),
                      thead: ({ children }) => (
                        <thead className="bg-[#141414] text-zinc-200">
                          {children}
                        </thead>
                      ),
                      tbody: ({ children }) => (
                        <tbody className="divide-y divide-zinc-800 bg-[#0a0a0a]">
                          {children}
                        </tbody>
                      ),
                      tr: ({ children }) => (
                        <tr className="divide-x divide-zinc-800 hover:bg-zinc-900/40">
                          {children}
                        </tr>
                      ),
                      th: ({ children }) => (
                        <th className="border-b border-zinc-800 px-3.5 py-2.5 font-semibold text-white">
                          {children}
                        </th>
                      ),
                      td: ({ children }) => (
                        <td className="px-3.5 py-2.5 text-zinc-300 align-top">
                          {children}
                        </td>
                      ),
                      code: ({ className, children, ...props }) => {
                        const match = /language-(\w+)/.exec(className || '');
                        const rawCode = String(children).replace(/\n$/, '');
                        const isBlock = Boolean(match) || rawCode.includes('\n');

                        if (isBlock) {
                          return (
                            <CodeBlockCard
                              language={match?.[1] || 'text'}
                              code={rawCode}
                              onPreview={onPreviewArtifact}
                            />
                          );
                        }

                        return (
                          <code
                            className="rounded-md border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[13px] text-zinc-100"
                            {...props}
                          >
                            {children}
                          </code>
                        );
                      },
                      pre: ({ children }) => <>{children}</>,
                    }}
                  >
                    {msg.content}
                  </ReactMarkdown>
                </div>
              ) : null}

              {/* Web Grounding Sources */}
              {msg.groundingSources && msg.groundingSources.length > 0 && (
                <div className="mt-3 w-full rounded-xl border border-zinc-800/90 bg-[#0b0b0b] p-3">
                  <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
                    <Globe className="h-3.5 w-3.5 text-[#2f7bff]" />
                    <span>Grounding Sources</span>
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {msg.groundingSources.map((src) => (
                      <a
                        key={src.uri}
                        href={src.uri}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex max-w-[260px] items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#121212] px-2.5 py-1.5 text-xs text-zinc-200 transition-colors hover:border-zinc-700 hover:text-white"
                      >
                        <span className="truncate">
                          {src.title || src.uri}
                        </span>
                        <ExternalLink className="h-3 w-3 shrink-0 text-zinc-500" />
                      </a>
                    ))}
                  </div>
                </div>
              )}

              {/* ActionBar + Token Usage */}
              {!isActivelyStreaming && (msg.content || msg.error) && (
                <div className="mt-2.5 flex w-full flex-wrap items-center justify-between gap-2 text-zinc-500">
                  <div className="flex items-center gap-1">
                    {msg.content && (
                      <button
                        type="button"
                        onClick={() => handleCopyMessage(msg)}
                        aria-label="Copy response"
                        title="Copy"
                        className="rounded-lg p-1.5 transition-colors hover:bg-zinc-900 hover:text-zinc-200 cursor-pointer"
                      >
                        {copiedId === msg.id ? (
                          <Check className="h-4 w-4 text-emerald-400" />
                        ) : (
                          <Copy className="h-4 w-4" />
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => onFeedback(msg.id, 'like')}
                      aria-label="Like response"
                      aria-pressed={msg.feedback === 'like'}
                      title="Like"
                      className={cn(
                        'rounded-lg p-1.5 transition-colors hover:bg-zinc-900 cursor-pointer',
                        msg.feedback === 'like'
                          ? 'text-white bg-zinc-900'
                          : 'hover:text-zinc-200',
                      )}
                    >
                      <ThumbsUp className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onFeedback(msg.id, 'dislike')}
                      aria-label="Dislike response"
                      aria-pressed={msg.feedback === 'dislike'}
                      title="Dislike"
                      className={cn(
                        'rounded-lg p-1.5 transition-colors hover:bg-zinc-900 cursor-pointer',
                        msg.feedback === 'dislike'
                          ? 'text-white bg-zinc-900'
                          : 'hover:text-zinc-200',
                      )}
                    >
                      <ThumbsDown className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onRegenerate(msg.id)}
                      aria-label="Regenerate response"
                      title="Regenerate"
                      className="rounded-lg p-1.5 transition-colors hover:bg-zinc-900 hover:text-zinc-200 cursor-pointer"
                    >
                      <RotateCcw className="h-4 w-4" />
                    </button>

                    {msg.content && (
                      <button
                        type="button"
                        onClick={() => void handleSpeak(msg)}
                        aria-label={
                          speakingId === msg.id
                            ? 'Stop reading aloud'
                            : 'Read response aloud'
                        }
                        title={
                          speakingId === msg.id
                            ? 'Stop speaking'
                            : 'Read aloud (Gemini TTS)'
                        }
                        className={cn(
                          'rounded-lg p-1.5 transition-colors hover:bg-zinc-900 cursor-pointer',
                          speakingId === msg.id
                            ? 'text-[#2f7bff] bg-zinc-900'
                            : 'hover:text-zinc-200',
                        )}
                      >
                        {loadingTtsId === msg.id ? (
                          <Loader2 className="h-4 w-4 animate-spin text-[#2f7bff]" />
                        ) : speakingId === msg.id ? (
                          <VolumeX className="h-4 w-4" />
                        ) : (
                          <Volume2 className="h-4 w-4" />
                        )}
                      </button>
                    )}
                  </div>

                  {msg.usage && msg.usage.totalTokens > 0 && (
                    <span className="text-[11px] font-mono tabular-nums text-zinc-500">
                      {msg.usage.promptTokens} in · {msg.usage.outputTokens} out
                      ({msg.usage.totalTokens} tok)
                    </span>
                  )}
                </div>
              )}
            </article>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
