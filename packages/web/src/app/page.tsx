import { redirect } from 'next/navigation';

export default function HomePage() {
  redirect('/dashboard/benchmarks');
  return null;
}
