'use client';

import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';

export default function DashboardPage() {
  const { user } = useAuth();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold text-gray-900">Mithqal</h1>
        <p className="mt-2 text-gray-600">
          Signed in via Hamza Labs Auth{user?.id ? ` (${user.id})` : ''}.
        </p>
      </div>
      <div>
        <Link
          className="inline-block rounded-sm bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800"
          href="/dashboard/benchmarks"
        >
          Open benchmark comparisons &amp; judge verdicts
        </Link>
      </div>
    </div>
  );
}
