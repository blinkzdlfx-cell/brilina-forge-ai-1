import React, { useMemo, useState } from 'react';
import {
  BarChart3,
  Bot,
  Check,
  Database,
  FolderGit2,
  MessageSquare,
  PanelLeftClose,
  Pencil,
  Search,
  Settings,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import { groupConversations } from '../lib/chatUtils';
import type { AuthUser, Conversation } from '../lib/types';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

interface SidebarProps {
  conversations: Conversation[];
  activeId: string;
  isOpen: boolean;
  userName: string;
  authUser: AuthUser | null;
  connectedRepo: string;
  knowledgeDocCount: number;
  activeTaskCount?: number;
  onCloseMobile: () => void;
  onToggleCollapse: () => void;
  onNewChat: () => void;
  onSelectChat: (id: string) => void;
  onRenameChat: (id: string, newTitle: string) => void;
  onDeleteChat: (id: string) => void;
  onOpenTasks: () => void;
  onOpenKnowledge: () => void;
  onOpenModelChart: () => void;
  onOpenSettings: (
    tab?: 'general' | 'providers' | 'github' | 'stack' | 'account',
  ) => void;
  onOpenAuth: () => void;
}

export function Sidebar({
  conversations,
  activeId,
  isOpen,
  userName,
  authUser,
  connectedRepo,
  knowledgeDocCount,
  activeTaskCount = 0,
  onCloseMobile,
  onToggleCollapse,
  onNewChat,
  onSelectChat,
  onRenameChat,
  onDeleteChat,
  onOpenTasks,
  onOpenKnowledge,
  onOpenModelChart,
  onOpenSettings,
  onOpenAuth,
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [avatarError, setAvatarError] = useState(false);

  const grouped = useMemo(
    () => groupConversations(conversations, searchQuery),
    [conversations, searchQuery],
  );

  const startRename = (conv: Conversation) => {
    setEditingId(conv.id);
    setDraftTitle(conv.title);
  };

  const commitRename = (id: string) => {
    const trimmed = draftTitle.trim();
    if (trimmed) {
      onRenameChat(id, trimmed);
    }
    setEditingId(null);
  };

  const cancelRename = () => {
    setEditingId(null);
    setDraftTitle('');
  };

  const effectiveName = authUser?.displayName || userName;
  const initials =
    effectiveName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || 'BF';

  return (
    <>
      {isOpen && (
        <button
          type="button"
          aria-label="Close sidebar overlay"
          onClick={onCloseMobile}
          className="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs lg:hidden"
        />
      )}

      <aside
        aria-label="Conversation sidebar"
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex h-full w-[260px] shrink-0 flex-col border-r border-zinc-900 bg-[#0a0a0a] text-zinc-100 transition-transform duration-200 ease-out lg:static lg:z-auto',
          isOpen ? 'translate-x-0' : '-translate-x-full lg:hidden',
        )}
      >
        {/* Top bar */}
        <div className="flex items-center justify-between px-3 pt-3 pb-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onToggleCollapse}
            aria-label="Collapse sidebar"
            className="h-9 w-9 text-zinc-400 hover:bg-zinc-900 hover:text-white"
          >
            <PanelLeftClose className="h-4 w-4" />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onNewChat}
            aria-label="New Chat"
            className="h-9 gap-2 rounded-xl px-3 text-sm font-medium text-zinc-200 hover:bg-zinc-900 hover:text-white"
          >
            <SquarePen className="h-4 w-4" />
            <span>New chat</span>
          </Button>
        </div>

        {/* Search input */}
        <div className="px-3 pb-3">
          <div className="relative flex items-center">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-zinc-500"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search chats"
              aria-label="Search chats"
              className="h-9 w-full rounded-xl border border-zinc-800/80 bg-[#121212] pl-8 pr-8 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 rounded-md p-1 text-zinc-500 hover:text-zinc-200 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Grouped history */}
        <nav
          aria-label="Chat history"
          className="flex-1 overflow-y-auto px-2 pb-3"
        >
          {grouped.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-zinc-500">
              {searchQuery
                ? 'No matching conversations.'
                : 'Your conversations will appear here.'}
            </div>
          ) : (
            <div className="space-y-5">
              {grouped.map((group) => (
                <div key={group.label}>
                  <h2 className="px-2.5 pb-1.5 text-xs font-medium text-zinc-500">
                    {group.label}
                  </h2>
                  <ul className="space-y-0.5">
                    {group.items.map((conv) => {
                      const isActive = conv.id === activeId;
                      const isEditing = editingId === conv.id;

                      return (
                        <li
                          key={conv.id}
                          className={cn(
                            'group relative flex items-center rounded-xl transition-colors',
                            isActive
                              ? 'bg-zinc-900 text-white'
                              : 'text-zinc-300 hover:bg-zinc-900/60 hover:text-white',
                          )}
                        >
                          {isEditing ? (
                            <div className="flex w-full items-center gap-1 px-2 py-1.5">
                              <input
                                type="text"
                                value={draftTitle}
                                onChange={(e) => setDraftTitle(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitRename(conv.id);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    cancelRename();
                                  }
                                }}
                                aria-label="Rename conversation title"
                                autoFocus
                                className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-white focus:outline-none"
                              />
                              <button
                                type="button"
                                aria-label="Save title"
                                onClick={() => commitRename(conv.id)}
                                className="rounded-md p-1 text-zinc-300 hover:bg-zinc-800 hover:text-white cursor-pointer"
                              >
                                <Check className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label="Cancel rename"
                                onClick={cancelRename}
                                className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => onSelectChat(conv.id)}
                                className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-sm cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600 rounded-xl"
                              >
                                <MessageSquare
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-zinc-500"
                                />
                                <span className="truncate">{conv.title}</span>
                              </button>
                              <div className="flex shrink-0 items-center gap-0.5 pr-1.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                                <button
                                  type="button"
                                  aria-label={`Rename ${conv.title}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    startRename(conv);
                                  }}
                                  className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white cursor-pointer"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Delete ${conv.title}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onDeleteChat(conv.id);
                                  }}
                                  className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-red-400 cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </nav>

        {/* Bottom footer: Agent Tasks, Knowledge Base, GitHub Repo, Model Chart, Settings + Account */}
        <div className="border-t border-zinc-900 p-2.5 space-y-1">
          <button
            type="button"
            onClick={onOpenTasks}
            className="flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-sm text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600"
          >
            <span className="flex items-center gap-2.5">
              <Bot className="h-4 w-4 text-[#2f7bff]" />
              <span>Agent Tasks</span>
            </span>
            {activeTaskCount > 0 && (
              <span className="text-xs font-mono tabular-nums text-[#5b9bff]">
                {activeTaskCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onOpenKnowledge}
            className="flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-sm text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600"
          >
            <span className="flex items-center gap-2.5">
              <Database className="h-4 w-4 text-zinc-400" />
              <span>Knowledge &amp; Vectors</span>
            </span>
            {knowledgeDocCount > 0 && (
              <span className="text-xs font-mono tabular-nums text-zinc-400">
                {knowledgeDocCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => onOpenSettings('github')}
            className="flex w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-sm text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600"
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <FolderGit2 className="h-4 w-4 shrink-0 text-zinc-400" />
              <span className="truncate">
                {connectedRepo || 'GitHub & Coding'}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={onOpenModelChart}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600"
          >
            <BarChart3 className="h-4 w-4 text-zinc-400" />
            <span>Model Chart &amp; Stack</span>
          </button>

          <button
            type="button"
            onClick={() => onOpenSettings('general')}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm text-zinc-300 transition-colors hover:bg-zinc-900 hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600"
          >
            <Settings className="h-4 w-4 text-zinc-400" />
            <span>Settings</span>
          </button>

          <button
            type="button"
            onClick={onOpenAuth}
            aria-label="Open account settings"
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-zinc-900 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-600"
          >
            {!avatarError ? (
              <img
                src="/src/assets/images/user_avatar_portrait_1796676996940.jpg"
                alt={effectiveName}
                referrerPolicy="no-referrer"
                onError={() => setAvatarError(true)}
                className="h-8 w-8 shrink-0 rounded-full object-cover border border-zinc-800"
              />
            ) : (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-zinc-800 bg-zinc-900 text-xs font-semibold text-zinc-200">
                {initials}
              </div>
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-zinc-100">
                {effectiveName}
              </p>
              <p className="truncate text-xs text-zinc-500">
                {authUser ? authUser.email : 'Sign in to sync'}
              </p>
            </div>
          </button>
        </div>
      </aside>
    </>
  );
}
