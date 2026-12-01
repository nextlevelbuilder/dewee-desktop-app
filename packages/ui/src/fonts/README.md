# Design fonts

The client renders its four design families from local files only. No font CDN is contacted at runtime, so the desktop app keeps to its bundled-asset CSP and the web/PWA offline shell renders with the right fonts.

| Family | Use | Weights / styles | Source package (pinned) | Upstream | Licence |
| --- | --- | --- | --- | --- | --- |
| Be Vietnam Pro | Body and UI | 400, 500, 600 | `@fontsource/be-vietnam-pro@5.3.0` | [bettergui/BeVietnamPro](https://github.com/bettergui/BeVietnamPro) | [OFL 1.1](./licenses/be-vietnam-pro-OFL.txt) |
| Newsreader | Headings, wordmark, seal | variable 200–800, `opsz` 6–72, normal and italic | `@fontsource-variable/newsreader@5.3.0` | [productiontype/Newsreader](https://github.com/productiontype/Newsreader) | [OFL 1.1](./licenses/newsreader-OFL.txt) |
| JetBrains Mono | Eyebrows, tags, keys, IDs, money, code | 400, 500 | `@fontsource/jetbrains-mono@5.3.0` | [JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono) | [OFL 1.1](./licenses/jetbrains-mono-OFL.txt) |
| Ms Madi | Decorative signature aside | 400 | `@fontsource/ms-madi@5.3.0` | [googlefonts/ms-madi](https://github.com/googlefonts/ms-madi) | [OFL 1.1](./licenses/ms-madi-OFL.txt) |

- `fonts.css` declares every `@font-face` once, with `font-display: swap`, under the family names that `tokens.css` uses. Both apps get it through `@dewee/ui`.
- Only the `latin`, `latin-ext` and `vietnamese` subsets are declared (split by `unicode-range`), which covers English and Vietnamese UI copy including every diacritic.
- URLs carry `?no-inline` so Vite always emits real `.woff2` files. A `data:` font would be blocked by the desktop CSP (`font-src 'self'`).
- The web service worker precaches the emitted `.woff2` files with the rest of the public app shell.
- Versions are pinned exactly in `packages/ui/package.json` and the lockfile records their integrity hashes. To upgrade, bump the pins, rebuild, and refresh the licence copies in `licenses/` from each package's `LICENSE`.
- `fonts.test.ts` fails the test run if a font CDN URL appears in either app's `index.html` or in the UI stylesheets.
