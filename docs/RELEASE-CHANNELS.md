# Release channels

The Release workflow (`.github/workflows/release.yml`) publishes three channels. Versions come from Conventional Commits since the last stable tag (git-cliff).

| Channel | Started by | Tag | App identity | macOS | Windows | Linux | Approval |
| --- | --- | --- | --- | --- | --- | --- | --- |
| beta (internal) | every push to `dev` | `vX.Y.Z-beta.N` | Dewee Beta (`sh.dewee.desktop.beta`), staging sign-in | signed + notarized when the Apple secrets are set | unsigned (NSIS) | unsigned | none |
| public-beta | Run workflow on `main`, channel `public-beta` | `vX.Y.Z-rc.N` | Dewee (`sh.dewee.desktop`), production | signed + notarized (required) | SSL.com signed (NSIS) | unsigned preview | owner, environment `public-beta-release` |
| stable | Run workflow on `main`, channel `stable` | `vX.Y.Z` | Dewee (`sh.dewee.desktop`), production | signed + notarized (required) | SSL.com signed (NSIS + MSI) | unsigned | owner, environment `stable-release` |

Public beta targets macOS and Windows; Linux builds are released alongside as a preview.

## Why `main` does not release on push

Windows is Authenticode-signed with an SSL.com eSigner certificate shared with other products, and eSigner signatures are a yearly quota. Every signed release is therefore started on purpose. Code reaches `main` through a reviewed `dev → main` pull request; merging it releases nothing until the owner runs the workflow and approves the environment.

## Signed channels: what is checked

Before any tag or draft exists, the `full-suite` job runs lint, typecheck, unit tests and the Rust host checks, and fails when a signing secret is missing:

- macOS: see [MACOS-SIGNING.md](MACOS-SIGNING.md).
- Windows: repository secrets `SSL_ESIGNER_USERNAME`, `SSL_ESIGNER_PASSWORD`, `SSL_ESIGNER_TOTP_SECRET`, `SSL_ESIGNER_CREDENTIAL_ID`. Tauri calls `.github/scripts/sign-windows.sh` for each executable and the installer (`tauri.windows-signing.conf.json`); the script downloads a SHA256-pinned CodeSignTool, signs with retries and refuses a file whose signature or timestamp does not verify on Windows.

After the macOS build, the workflow also asserts that the app and every bundled executable have a designated requirement made only of their identifier and the Team ID (no cdhash). Screen Recording and Accessibility grants are keyed on that requirement, so a grant survives updates.

## Updates

The desktop app updates itself from GitHub Releases. Each build bakes in its channel's manifest (`apps/desktop/src-tauri/tauri.updater.<channel>.conf.json`), so a build only ever sees its own channel:

| Channel | Manifest |
| --- | --- |
| beta | `releases/download/updater/latest-beta.json` |
| public-beta | `releases/download/updater/latest-public-beta.json` |
| stable | `releases/download/updater/latest-stable.json` |

- Manifests live on the fixed `updater` release (a prerelease that is never "latest"), because prerelease channels have no `releases/latest` address. The `updater-manifest` job writes the channel's manifest once the release is published, from its assets: the universal macOS app archive for both Mac architectures, the Windows NSIS installer and the Linux AppImage. It fails when an installer or its signature is missing. Do not delete the `updater` release.
- Public-beta and stable are the same app identity. A stable release also writes the public-beta manifest unless a newer rc is already there, so public-beta installs move on to stable. Once on a stable build, an install reads the stable manifest from then on; the public beta is joined by installing an rc again.
- Update archives are signed with the updater key (repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`); every channel's release stops in the `version` job without them. The public key is in `tauri.conf.json`. Changing the key strands every installed app, which then has to be reinstalled by hand.
- The app checks about 20 seconds after launch and from Settings, downloads in the background, verifies the signature, and installs only when the person presses Restart to update. It refuses while unsent work would be lost. Linux deb and rpm installs update through the package manager; only the AppImage updates itself. Local and development builds have no manifest and say updates are not configured.

## Running a signed release

1. Merge the reviewed `dev → main` pull request.
2. Actions → Release → Run workflow, branch `main`, channel `public-beta` or `stable`.
3. Approve the environment when the full suite has passed.
4. A failed build leaves the release as a draft; re-run the workflow to finish the same version.
