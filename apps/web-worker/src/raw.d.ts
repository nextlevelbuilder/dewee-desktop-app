/** A file's text imported with Vite's `?raw` suffix. Tests only: wrangler never bundles it. */
declare module "*?raw" {
  const text: string;
  export default text;
}
