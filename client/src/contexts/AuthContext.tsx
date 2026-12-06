import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { authApi } from '../api/authApi';
import type { User } from '../api/authApi';

export type { User };

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  signup: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider(props: AuthProviderProps) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // StrictMode double-invokes effects in dev; a stale probe must never
    // clobber the state of the surviving provider instance.
    let cancelled = false;
    authApi
      .me()
      .then((foundUser) => {
        if (!cancelled) {
          setUser(foundUser);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setUser(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (username: string, password: string): Promise<void> => {
    const loggedInUser = await authApi.login(username, password);
    setUser(loggedInUser);
  }, []);

  const signup = useCallback(async (username: string, password: string): Promise<void> => {
    const createdUser = await authApi.signup(username, password);
    setUser(createdUser);
  }, []);

  const logout = useCallback(async (): Promise<void> => {
    try {
      await authApi.logout();
    } catch {
      // A failed network call must not leave an unhandled rejection or keep
      // the local user signed in; the finally block below clears it.
    } finally {
      setUser(null);
    }
  }, []);

  const value = useMemo(() => {
    return { user, loading, login, signup, logout };
  }, [user, loading, login, signup, logout]);

  return <AuthContext.Provider value={value}>{props.children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) {
    throw new Error('useAuth must be called inside an AuthProvider');
  }
  return value;
}
