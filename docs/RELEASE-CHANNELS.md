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

## Running a signed release

1. Merge the reviewed `dev → main` pull request.
2. Actions → Release → Run workflow, branch `main`, channel `public-beta` or `stable`.
3. Approve the environment when the full suite has passed.
4. A failed build leaves the release as a draft; re-run the workflow to finish the same version.
