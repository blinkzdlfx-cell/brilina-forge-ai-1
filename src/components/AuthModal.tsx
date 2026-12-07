import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  KeyRound,
  Loader2,
  LogOut,
  MailCheck,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import {
  isSupabaseBrowserConfigured,
  sendPasswordRecoveryEmail,
  signInWithSupabase,
  signOutSupabase,
  signUpWithSupabase,
  updateSupabasePassword,
} from '../lib/supabase/client';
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
  recoveryMode?: boolean;
  onRecoveryComplete?: () => void;
  onAuthenticated: (token: string, user: AuthUser) => void;
  onSignOut: () => void;
}

export function AuthModal({
  open,
  onOpenChange,
  user,
  dbProvider,
  recoveryMode = false,
  onRecoveryComplete,
  onAuthenticated,
  onSignOut,
}: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'register' | 'forgot' | 'recovery'>(
    recoveryMode ? 'recovery' : 'login',
  );
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const supabaseReady = isSupabaseBrowserConfigured();

  useEffect(() => {
    if (recoveryMode) {
      setMode('recovery');
    }
  }, [recoveryMode]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      if (mode === 'forgot') {
        await sendPasswordRecoveryEmail(email);
        setNotice(
          'Password reset link sent. Open the recovery email to finish updating your password.',
        );
        return;
      }

      if (mode === 'recovery') {
        await updateSupabasePassword(password);
        setPassword('');
        setNotice('Your password has been updated cleanly.');
        onRecoveryComplete?.();
        setMode('login');
        return;
      }

      if (mode === 'register') {
        const res = await signUpWithSupabase({
          email,
          password,
          displayName,
        });
        setPassword('');
        if (res.needsEmailVerification || !res.token || !res.user) {
          setNotice(
            'Account created! Check your inbox to verify your email address before signing in.',
          );
          setMode('login');
          return;
        }
        onAuthenticated(res.token, res.user);
        onOpenChange(false);
        return;
      }

      const res = await signInWithSupabase({ email, password });
      setPassword('');
      onAuthenticated(res.token, res.user);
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
              {user
                ? 'Brilina Forge Account'
                : mode === 'recovery'
                  ? 'Reset Account Password'
                  : 'Supabase Cloud Account'}
            </span>
          </DialogTitle>
          <DialogDescription>
            {user
              ? `Authenticated via Supabase Auth · Workspace backend: ${dbProvider}`
              : 'Sign in with Supabase Auth to sync conversations, encrypted BYOK keys, GitHub App installs, and live background agent tasks.'}
          </DialogDescription>
        </DialogHeader>

        {!supabaseReady && !user && (
          <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-950/20 p-3 text-xs text-amber-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <p className="font-medium">Supabase browser environment not set</p>
              <p className="mt-0.5 text-amber-300/80">
                Add <code className="font-mono">VITE_SUPABASE_URL</code> and{' '}
                <code className="font-mono">VITE_SUPABASE_ANON_KEY</code> to
                enable real account signup, login, email verification, and live
                task sync. Local chat remains available.
              </p>
            </div>
          </div>
        )}

        {user && mode !== 'recovery' ? (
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
              <p className="text-xs text-zinc-500 flex items-center gap-1.5">
                <MailCheck className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  {user.emailConfirmed
                    ? 'Email verified · RLS-protected session'
                    : 'Supabase Auth active · RLS-protected'}
                </span>
              </p>
            </div>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void signOutSupabase();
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
            {mode !== 'recovery' && (
              <div className="flex items-center gap-1 rounded-xl border border-zinc-800 bg-[#0b0b0b] p-1">
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setError(null);
                    setNotice(null);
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
                    setNotice(null);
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
            )}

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

              {mode !== 'recovery' && (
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
              )}

              {mode !== 'forgot' && (
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="auth-password"
                      className="block text-xs font-medium text-zinc-300"
                    >
                      {mode === 'recovery' ? 'New Password' : 'Password'}
                    </label>
                    {mode === 'login' && (
                      <button
                        type="button"
                        onClick={() => {
                          setMode('forgot');
                          setError(null);
                          setNotice(null);
                        }}
                        className="text-xs text-[#5b9bff] hover:underline cursor-pointer"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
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
              )}

              {notice && (
                <p className="text-xs text-emerald-400">{notice}</p>
              )}
              {error && <p className="text-xs text-red-400">{error}</p>}

              <div className="flex items-center justify-between gap-2 pt-2">
                {mode === 'forgot' ? (
                  <button
                    type="button"
                    onClick={() => {
                      setMode('login');
                      setError(null);
                      setNotice(null);
                    }}
                    className="text-xs text-zinc-400 hover:text-zinc-200 cursor-pointer"
                  >
                    Back to Sign In
                  </button>
                ) : (
                  <span />
                )}

                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpenChange(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={loading || !supabaseReady}
                    className="gap-1.5"
                  >
                    {loading ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      mode === 'recovery' && <KeyRound className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {mode === 'register'
                        ? 'Create Account'
                        : mode === 'forgot'
                          ? 'Send Reset Link'
                          : mode === 'recovery'
                            ? 'Update Password'
                            : 'Sign In'}
                    </span>
                  </Button>
                </div>
              </div>
            </form>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
