import { Suspense } from 'react';

// The page reads the token from the URL (useSearchParams), which Next requires to sit
// inside a Suspense boundary when the page is prerendered.
export default function VerifyEmailLayout({ children }: { children: React.ReactNode }) {
  return <Suspense>{children}</Suspense>;
}
