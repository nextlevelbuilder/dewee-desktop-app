/**
 * A file's text imported with Vite's `?raw` suffix, for tests only (vitest resolves it).
 *
 * Limit: this declaration is ambient for all of `src`, so Worker code importing `?raw` would
 * typecheck too, but wrangler's bundler does not support the suffix and the deploy would fail.
 * Never import `?raw` outside a `*.test.ts` file.
 */
declare module "*?raw" {
  const text: string;
  export default text;
}
