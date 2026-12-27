import { safeReturnPath } from '@/lib/utils/safeReturnPath';

describe('safeReturnPath', () => {
  const origin = 'https://mithqal.dev';

  it('rejects open-redirect payloads including backslash and tab tricks', () => {
    expect(safeReturnPath('/\\evil.example/x', origin)).toBe('/dashboard/benchmarks');
    expect(safeReturnPath('/\t/evil.example/x', origin)).toBe('/dashboard/benchmarks');
    expect(safeReturnPath('//evil.example/x', origin)).toBe('/dashboard/benchmarks');
    expect(safeReturnPath('https://evil.example/x', origin)).toBe('/dashboard/benchmarks');
    expect(safeReturnPath('/login', origin)).toBe('/dashboard/benchmarks');
    expect(safeReturnPath(null, origin)).toBe('/dashboard/benchmarks');
  });

  it('allows same-origin dashboard paths with query/hash', () => {
    expect(safeReturnPath('/dashboard', origin)).toBe('/dashboard');
    expect(safeReturnPath('/dashboard/benchmarks?batch=abc#top', origin)).toBe('/dashboard/benchmarks?batch=abc#top');
  });
});
