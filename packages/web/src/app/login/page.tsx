'use client';

import React, { useEffect } from 'react';
import type { Route } from 'next';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';

const SIGNIN_MESSAGES: Record<string, string> = {
  no_account: 'This Hamza Labs Auth account does not have access to Mithqal.',
  cancelled: 'Sign-in was cancelled.',
  expired: 'The sign-in session expired. Please try again.',
  failed: 'Sign-in could not be completed. Please try again.',
};

export default function LoginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { login, isAuthenticated, loading } = useAuth();
  const signinOutcome = searchParams?.get('signin') ?? '';
  const notice = signinOutcome ? SIGNIN_MESSAGES[signinOutcome] ?? SIGNIN_MESSAGES.failed : null;

  useEffect(() => {
    if (!loading && isAuthenticated) {
      const requested = searchParams?.get('returnUrl');
      const returnUrl =
        requested && requested.startsWith('/') && !requested.startsWith('//')
          ? requested
          : '/dashboard/benchmarks';
      router.push(returnUrl as Route);
    }
  }, [isAuthenticated, loading, router, searchParams]);

  return (
    <main className="min-h-screen flex flex-col justify-center items-center px-4 py-12">
      <div className="w-full max-w-md bg-white/85 backdrop-blur-xs rounded-lg shadow-sm p-8 space-y-6">
        <div className="text-center space-y-2">
          <img src="/logo.png" alt="Mithqal" className="h-20 w-20 mx-auto object-contain" />
          <h1 className="text-3xl font-bold text-gray-900">Mithqal</h1>
          <p className="text-sm text-gray-600">
            Sign in with Hamza Labs Auth to view benchmark results.
          </p>
        </div>

        {notice && (
          <div className="rounded-md bg-red-50 p-4 text-sm text-red-800" role="alert">
            {notice}
          </div>
        )}

        <button
          type="button"
          onClick={login}
          className="w-full flex justify-center py-2.5 px-4 rounded-md shadow-xs text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 focus:outline-hidden focus:ring-2 focus:ring-offset-2 focus:ring-blue-600"
        >
          Continue with Hamza Labs Auth
        </button>
      </div>
    </main>
  );
}
