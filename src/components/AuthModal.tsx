import React, { useState } from 'react';
import { Loader2, LogOut, ShieldCheck, UserRound } from 'lucide-react';
import { loginAccount, registerAccount } from '../lib/gemini';
import type { AuthUser } from '../lib/types';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

interface AuthModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  user: AuthUser | null;
  dbProvider: string;
  onAuthenticated: (token: string, user: AuthUser) => void;
  onSignOut: () => void;
}

export function AuthModal({
  open,
  onOpenChange,
  user,
  dbProvider,
  onAuthenticated,
  onSignOut,
}: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const result =
        mode === 'register'
          ? await registerAccount({ email, password, displayName })
          : await loginAccount({ email, password });
      onAuthenticated(result.token, result.user);
      setPassword('');
      onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Authentication failed.',
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <UserRound className="h-5 w-5 text-[#2f7bff]" />
            <span>
              {user ? 'Brilina Forge Account' : 'Sign In to Cloud Workspace'}
            </span>
          </DialogTitle>
          <DialogDescription>
            {user
              ? `Signed in for conversation sync (${dbProvider} adapter).`
              : 'Authenticate to sync conversations and knowledge vectors across Neon or Supabase.'}
          </DialogDescription>
        </DialogHeader>

        {user ? (
          <div className="mt-4 space-y-4">
            <div className="rounded-xl border border-zinc-800 bg-[#0c0c0c] p-4 space-y-2">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-white">
                    {user.displayName}
                  </p>
                  <p className="text-xs text-zinc-400">{user.email}</p>
                </div>
                <ShieldCheck className="h-5 w-5 text-emerald-400" />
              </div>
              <p className="text-xs text-zinc-500">
                Session token held in memory · Adapter:{' '}
                <span className="font-mono text-zinc-300">{dbProvider}</span>
              </p>
            </div>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  onSignOut();
                  onOpenChange(false);
                }}
                className="gap-1.5"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Sign Out</span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => onOpenChange(false)}
              >
                Done
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <div className="flex items-center gap-1 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-1">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={cn(
                  'flex-1 rounded-lg py-1.5 text-xs font-medium transition-colors cursor-pointer',
                  mode === 'login'
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-zinc-200',
                )}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={cn(
                  'flex-1 rounded-lg py-1.5 text-xs font-medium transition-colors cursor-pointer',
                  mode === 'register'
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-zinc-200',
                )}
              >
                Create Account
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-3">
              {mode === 'register' && (
                <div className="space-y-1">
                  <label
                    htmlFor="auth-display-name"
                    className="block text-xs font-medium text-zinc-300"
                  >
                    Display Name
                  </label>
                  <input
                    id="auth-display-name"
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Alex Builder"
                    required
                    className="h-9 w-full rounded-xl border border-zinc-800 bg-[#0a0a0a] px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label
                  htmlFor="auth-email"
                  className="block text-xs font-medium text-zinc-300"
                >
                  Email
                </label>
                <input
                  id="auth-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@domain.com"
                  required
                  className="h-9 w-full rounded-xl border border-zinc-800 bg-[#0a0a0a] px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="auth-password"
                  className="block text-xs font-medium text-zinc-300"
                >
                  Password
                </label>
                <input
                  id="auth-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Minimum 8 characters"
                  minLength={8}
                  required
                  className="h-9 w-full rounded-xl border border-zinc-800 bg-[#0a0a0a] px-3 text-sm text-white placeholder:text-zinc-500 focus:border-zinc-700 focus:outline-none"
                />
              </div>

              {error && <p className="text-xs text-red-400">{error}</p>}

              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={loading} className="gap-1.5">
                  {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {mode === 'register' ? 'Create Account' : 'Sign In'}
                  </span>
                </Button>
              </div>
            </form>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
