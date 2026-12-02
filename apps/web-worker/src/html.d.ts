/** HTML files imported as text: wrangler's default `Text` module rule, and `vitest.config.ts` in tests. */
declare module "*.html" {
  const text: string;
  export default text;
}
