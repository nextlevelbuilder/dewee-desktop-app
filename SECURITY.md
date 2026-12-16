# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| Latest stable release (`vX.Y.Z`, starting with v0.1.0) | Yes. Security fixes ship in a new stable release. On macOS, with the Windows setup installer and with the Linux AppImage, the app offers it as an in-app update; `.deb`, `.rpm` and Windows `.msi` installs need the newer package installed by hand (see [Updates](README.md#updates)). |
| Latest public beta (`vX.Y.Z-rc.N`) | Best effort, fixed in the next public beta or stable release. |
| Internal beta builds (`vX.Y.Z-beta.N`, **Dewee Beta**) | No. They are internal test builds against staging. |
| Any older release | No. Update to the latest release of your channel. |

Until v0.1.0 is published, only prereleases exist: there is no supported stable release, and the latest public beta is covered on the best-effort basis above. Release channels and updates are described in [docs/RELEASE-CHANNELS.md](docs/RELEASE-CHANNELS.md).

## Reporting a vulnerability

Please report vulnerabilities privately via GitHub private vulnerability reporting if available. If not available, request a private maintainer contact without publishing exploit details or credentials. See [security architecture and release gates](docs/SECURITY.md). Do not test against production or customer systems without explicit authorization.
