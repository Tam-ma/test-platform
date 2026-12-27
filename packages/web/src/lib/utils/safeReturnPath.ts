/**
 * Validate a post-login returnUrl so only same-origin Mithqal dashboard paths are allowed.
 * Rejects protocol-relative URLs, backslashes (`/\evil.example`), and control characters (`/\t/evil.example`).
 */
export function safeReturnPath(requested: string | null | undefined, origin: string): string {
  const fallback = '/dashboard/benchmarks';
  if (!requested || typeof requested !== 'string') return fallback;
  if (!requested.startsWith('/') || requested.startsWith('//') || requested.includes('\\') || /[\u0000-\u001f\u007f]/.test(requested)) {
    return fallback;
  }
  try {
    const parsed = new URL(requested, origin);
    if (parsed.origin !== origin) return fallback;
    if (parsed.pathname !== '/dashboard' && !parsed.pathname.startsWith('/dashboard/')) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
