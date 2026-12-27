'use client';

import React, { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { AuthState, User } from '@/types/auth.types';

const API_BASE = () => process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3187';

interface AuthContextValue extends AuthState {
  login: () => void;
  logout: () => Promise<void>;
  refreshToken: () => Promise<void>;
  clearError: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const checkSession = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE()}/auth/me`, {
        credentials: 'include',
        cache: 'no-store',
      });
      if (!res.ok) {
        setUser(null);
        return;
      }
      const data = await res.json();
      if (data?.authenticated && data?.user?.id) {
        setUser({
          id: data.user.id,
          email: data.user.id,
          name: 'Mithqal Owner',
          role: 'owner',
          organizationId: data.user.organizationId,
          emailVerified: true,
          createdAt: '',
          updatedAt: '',
        });
      } else {
        setUser(null);
      }
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  const login = useCallback(() => {
    window.location.href = `${API_BASE()}/auth/oidc/start`;
  }, []);

  const logout = useCallback(async () => {
    try {
      await fetch(`${API_BASE()}/auth/logout`, {
        method: 'POST',
        credentials: 'include',
      });
    } finally {
      setUser(null);
      window.location.href = '/login';
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated: Boolean(user),
        user,
        accessToken: null,
        loading,
        error,
        login,
        logout,
        refreshToken: checkSession,
        clearError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
