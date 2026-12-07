/**
 * ============================================================================
 * Brilina Forge AI — Browser Supabase Client (Auth, Storage & Private Realtime)
 * ============================================================================
 * Uses strictly public `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
 * Never imports or accesses `SUPABASE_SERVICE_ROLE_KEY`.
 */
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import type { AuthUser, TaskProgressEvent } from '../types';

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
const supabaseAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

let browserClient: SupabaseClient | null = null;

export function isSupabaseBrowserConfigured(): boolean {
  return Boolean(supabaseUrl && supabaseAnonKey);
}

export function getSupabaseBrowserClient(): SupabaseClient | null {
  if (!isSupabaseBrowserConfigured()) return null;
  if (!browserClient) {
    browserClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
      },
    });
  }
  return browserClient;
}

export function mapSupabaseSessionToUser(session: Session | null): {
  token: string | null;
  user: AuthUser | null;
} {
  if (!session?.user || !session.access_token) {
    return { token: null, user: null };
  }
  const u = session.user;
  const metaName =
    typeof u.user_metadata?.display_name === 'string'
      ? u.user_metadata.display_name
      : undefined;
  const email = u.email || '';
  return {
    token: session.access_token,
    user: {
      userId: u.id,
      email,
      displayName: metaName || email.split('@')[0] || 'Builder',
      emailConfirmed: Boolean(u.email_confirmed_at),
    },
  };
}

export async function signUpWithSupabase(params: {
  email: string;
  password: string;
  displayName: string;
}): Promise<{
  needsEmailVerification: boolean;
  token: string | null;
  user: AuthUser | null;
}> {
  const client = getSupabaseBrowserClient();
  if (!client) {
    throw new Error(
      'Supabase Auth is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
    );
  }
  const { data, error } = await client.auth.signUp({
    email: params.email.trim().toLowerCase(),
    password: params.password,
    options: {
      data: {
        display_name: params.displayName.trim() || 'Builder',
      },
      emailRedirectTo:
        typeof window !== 'undefined' ? window.location.origin : undefined,
    },
  });
  if (error) {
    throw new Error(error.message);
  }
  const mapped = mapSupabaseSessionToUser(data.session);
  return {
    needsEmailVerification: !data.session,
    token: mapped.token,
    user: mapped.user,
  };
}

export async function signInWithSupabase(params: {
  email: string;
  password: string;
}): Promise<{ token: string; user: AuthUser }> {
  const client = getSupabaseBrowserClient();
  if (!client) {
    throw new Error(
      'Supabase Auth is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
    );
  }
  const { data, error } = await client.auth.signInWithPassword({
    email: params.email.trim().toLowerCase(),
    password: params.password,
  });
  if (error) {
    throw new Error(error.message);
  }
  const mapped = mapSupabaseSessionToUser(data.session);
  if (!mapped.token || !mapped.user) {
    throw new Error('Sign in succeeded but no active session was returned.');
  }
  return { token: mapped.token, user: mapped.user };
}

export async function sendPasswordRecoveryEmail(email: string): Promise<void> {
  const client = getSupabaseBrowserClient();
  if (!client) {
    throw new Error(
      'Supabase Auth is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
    );
  }
  const { error } = await client.auth.resetPasswordForEmail(
    email.trim().toLowerCase(),
    {
      redirectTo:
        typeof window !== 'undefined'
          ? `${window.location.origin}?auth_recovery=1`
          : undefined,
    },
  );
  if (error) {
    throw new Error(error.message);
  }
}

export async function updateSupabasePassword(newPassword: string): Promise<void> {
  const client = getSupabaseBrowserClient();
  if (!client) {
    throw new Error('Supabase Auth is not configured.');
  }
  const { error } = await client.auth.updateUser({ password: newPassword });
  if (error) {
    throw new Error(error.message);
  }
}

export async function signOutSupabase(): Promise<void> {
  const client = getSupabaseBrowserClient();
  if (!client) return;
  await client.auth.signOut();
}

/**
 * Subscribe to the authenticated user's private Realtime task-progress channel.
 * Authorization is enforced in Postgres via `realtime.messages` RLS policies
 * checking `realtime.topic() = 'task-progress:' || auth.uid()::text`.
 */
export function subscribeToPrivateTaskProgress(
  userId: string,
  accessToken: string,
  onEvent: (event: TaskProgressEvent) => void,
  onStatusChange?: (status: string) => void,
): () => void {
  const client = getSupabaseBrowserClient();
  if (!client || !userId || !accessToken) {
    return () => {};
  }

  void client.realtime.setAuth(accessToken);

  const channelName = `task-progress:${userId}`;
  const channel = client
    .channel(channelName, {
      config: {
        private: true,
        broadcast: { self: false },
      },
    })
    .on('broadcast', { event: 'task_progress' }, (message) => {
      const payload = message?.payload as TaskProgressEvent | undefined;
      if (payload && payload.taskId && payload.userId === userId) {
        onEvent(payload);
      }
    })
    .subscribe((status) => {
      onStatusChange?.(status);
    });

  return () => {
    void client.removeChannel(channel);
  };
}
