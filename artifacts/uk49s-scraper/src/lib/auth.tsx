import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';

export interface Profile {
  id: string;
  email: string | null;
  full_name: string | null;
  role: 'user' | 'admin';
  plan_id: string | null;
}

interface AuthState {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  isAdmin: boolean;
  /** True while the initial session is being restored. */
  loading: boolean;
  /** True while the profile row is being fetched. */
  profileLoading: boolean;
  signIn: (email: string, password: string) => Promise<{ error: string | null }>;
  signUp: (
    email: string,
    password: string,
    fullName: string,
  ) => Promise<{ error: string | null; needsConfirmation: boolean }>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

/**
 * Supabase calls can hang when the project is slow or unreachable. Every auth
 * round-trip is bounded so the UI can never be trapped on a loading spinner.
 */
const AUTH_TIMEOUT_MS = 10000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [profileLoading, setProfileLoading] = useState(false);

  const loadProfile = useCallback(async (userId: string) => {
    setProfileLoading(true);
    try {
      const query = supabase
        .from('profiles')
        .select('id, email, full_name, role, plan_id')
        .eq('id', userId)
        .maybeSingle();
      const result = await Promise.race([
        Promise.resolve(query),
        new Promise<{ data: Profile | null }>((resolve) =>
          setTimeout(() => resolve({ data: null }), AUTH_TIMEOUT_MS),
        ),
      ]);
      const loaded = (result.data as Profile | null) ?? null;
      // Admins always get premium access, whatever plan they bought.
      setProfile(
        loaded?.role === 'admin' && loaded.plan_id !== 'vip' ? { ...loaded, plan_id: 'vip' } : loaded,
      );
    } catch {
      // Supabase unreachable (offline / project disconnected): fall back to a
      // null profile so the app still renders instead of hanging.
      setProfile(null);
    } finally {
      setProfileLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;

    (async () => {
      // Bound the session restore so a hanging auth call cannot wedge startup,
      // and swallow rejections (e.g. "Failed to fetch" when Supabase is
      // unreachable) so loading ALWAYS clears.
      let nextSession: Session | null = null;
      try {
        const result = await Promise.race([
          supabase.auth.getSession(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), AUTH_TIMEOUT_MS)),
        ]);
        nextSession = result?.data?.session ?? null;
      } catch {
        nextSession = null;
      }
      if (!active) return;
      setSession(nextSession);
      setLoading(false);
      if (nextSession?.user) {
        void loadProfile(nextSession.user.id);
      } else {
        setProfileLoading(false);
      }
    })().catch(() => {
      // Last-resort guard: never leave the app on the loading screen.
      if (active) setLoading(false);
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      if (nextSession?.user) {
        void loadProfile(nextSession.user.id);
      } else {
        setProfile(null);
        setProfileLoading(false);
      }
    });

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, [loadProfile]);

  const signIn = useCallback(async (email: string, password: string) => {
    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password });
      return { error: error ? error.message : null };
    } catch {
      return { error: 'Could not reach the sign-in service. Please try again.' };
    }
  }, []);

  const signUp = useCallback(async (email: string, password: string, fullName: string) => {
    try {
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: { data: { full_name: fullName } },
      });
      return {
        error: error ? error.message : null,
        needsConfirmation: !error && !data.session,
      };
    } catch {
      return { error: 'Could not reach the sign-up service. Please try again.', needsConfirmation: false };
    }
  }, []);

  const signOut = useCallback(async () => {
    try {
      await supabase.auth.signOut();
    } catch {
      // Ignore network failures — clear local state regardless.
    }
    setProfile(null);
    setProfileLoading(false);
  }, []);

  const refreshProfile = useCallback(async () => {
    try {
      const { data } = await supabase.auth.getSession();
      if (data.session?.user) await loadProfile(data.session.user.id);
    } catch {
      setProfile(null);
      setProfileLoading(false);
    }
  }, [loadProfile]);

  const value = useMemo<AuthState>(
    () => ({
      session,
      user: session?.user ?? null,
      profile,
      isAdmin: profile?.role === 'admin',
      loading,
      profileLoading,
      signIn,
      signUp,
      signOut,
      refreshProfile,
    }),
    [session, profile, loading, profileLoading, signIn, signUp, signOut, refreshProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
