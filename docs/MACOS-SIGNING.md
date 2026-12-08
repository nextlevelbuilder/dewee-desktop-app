# macOS signing and notarization

The Release workflow (`.github/workflows/release.yml`) signs the macOS app with a Developer ID Application certificate, with the hardened runtime, notarizes it with Apple, staples the ticket, and then verifies the result. Which repository secrets are set decides what happens:

| Secrets | Beta (`dev`) | Stable (`main`) |
| --- | --- | --- |
| Certificate set and one notarization set complete | Signed, notarized, verified | Signed, notarized, verified |
| Anything missing | Unsigned build with a warning; release notes say so | Release stops before tagging |

Pull requests and forks never see these secrets; CI builds there stay unsigned. `.github/scripts/apple-signing-mode.sh` decides the mode and prints only secret names, never values.

## Secrets

Certificate (always needed):

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64 of the exported Developer ID Application `.p12` (certificate and private key) |
| `APPLE_CERTIFICATE_PASSWORD` | Password chosen when exporting the `.p12` |
| `APPLE_SIGNING_IDENTITY` | Full identity name, for example `Developer ID Application: <Name> (<TEAMID>)` |

Notarization, option A (preferred): App Store Connect API key, used through `notarytool`:

| Secret | Value |
| --- | --- |
| `APPLE_API_KEY` | Key ID |
| `APPLE_API_ISSUER` | Issuer ID |
| `APPLE_API_KEY_P8_BASE64` | Base64 of the downloaded `AuthKey_<KeyID>.p8` |

Notarization, option B (fallback): Apple ID with an app-specific password:

| Secret | Value |
| --- | --- |
| `APPLE_ID` | Apple ID email of the developer account |
| `APPLE_PASSWORD` | App-specific password (not the account password) |
| `APPLE_TEAM_ID` | 10-character Team ID |

When both option sets are complete, the API key is used.

## Owner checklist

Only the Account Holder or an Admin of the Apple Developer Program team can do steps 1–2.

1. **Developer ID Application certificate** (developer.apple.com → Certificates, IDs & Profiles → Certificates → +).
   - On a Mac, Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority, saved to disk.
   - Choose *Developer ID Application* (G2 Sub-CA), upload the request, download the `.cer`, double-click to install it in the login keychain.
   - In Keychain Access → My Certificates, export the certificate *with its private key* as `developer-id.p12` and set a strong password.
   - Note the identity name: `security find-identity -v -p codesigning`.
2. **App Store Connect API key** (appstoreconnect.apple.com → Users and Access → Integrations → App Store Connect API → Team Keys → +).
   - Access: *Developer* is enough for notarization.
   - Download `AuthKey_<KeyID>.p8` (only once) and note the Key ID and Issuer ID.
   - Fallback instead: appleid.apple.com → Sign-In and Security → App-Specific Passwords, and the Team ID from developer.apple.com → Membership.
3. **Set the repository secrets** from a shell where `gh` is signed in with admin access to the repository. Each command reads the value from a file or a prompt, so it does not land in shell history:

   ```bash
   REPO=nextlevelbuilder/dewee-desktop-app
   base64 -i developer-id.p12 | gh secret set APPLE_CERTIFICATE -R "$REPO"
   gh secret set APPLE_CERTIFICATE_PASSWORD -R "$REPO"      # prompts for the value
   gh secret set APPLE_SIGNING_IDENTITY -R "$REPO"          # prompts; the full identity name
   gh secret set APPLE_API_KEY -R "$REPO"                   # prompts; Key ID
   gh secret set APPLE_API_ISSUER -R "$REPO"                # prompts; Issuer ID
   base64 -i AuthKey_XXXXXXXXXX.p8 | gh secret set APPLE_API_KEY_P8_BASE64 -R "$REPO"
   ```

   Option B instead of the API key: `gh secret set APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` the same way.
4. **Delete the local exports** (`developer-id.p12`, the `.p8`) once a backup is stored in a password manager, and check names only with `gh secret list -R "$REPO"`.
5. **Start a beta with fresh notes**: see the note in [Computer Use](COMPUTER-USE.md) step 4 (a draft keeps the notes it was created with). The run log shows `macOS notarization: api` (or `apple-id`) and the verification step.

## What the workflow checks

After `tauri-action` signs, notarizes and staples, the step *Verify signature, Gatekeeper and notarization ticket (macOS)* runs on the universal build:

- `codesign --verify --deep --strict` on the `.app`, and the signature must carry the hardened runtime flag;
- `spctl --assess --type execute` (Gatekeeper accepts the app as notarized Developer ID);
- `xcrun stapler validate` on the `.app`;
- the `.dmg` is notarized and stapled in this step (Tauri notarizes only the app), then `codesign --verify`, `spctl --assess --type open` and `stapler validate` run on it and it replaces the asset on the draft release.

Any failure fails the desktop job, and the release stays a draft.

## Notes

- Tauri imports the `.p12` into a temporary keychain on the runner and signs the bundled device broker sidecar with the app. The hardened runtime is Tauri's default; no entitlements file is set today. If a future feature needs one (for example JIT or library validation exceptions), add `bundle.macOS.entitlements` in `tauri.conf.json` and keep it minimal.
- Rotation: the API key can be revoked in App Store Connect at any time; replace the three `APPLE_API_*` secrets. Developer ID certificates are valid for five years; already notarized builds keep working after expiry.
- Unverified until the first signed run: the exact bundle paths, Gatekeeper on the hosted runner and the stapled disk image.
