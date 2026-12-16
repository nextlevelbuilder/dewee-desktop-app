# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| Latest stable release (`vX.Y.Z`, starting with v0.1.0) | Yes. Security fixes ship in a new stable release; the in-app updater delivers it. |
| Latest public beta (`vX.Y.Z-rc.N`) | Best effort, fixed in the next public beta or stable release. |
| Internal beta builds (`vX.Y.Z-beta.N`, **Dewee Beta**) | No. They are internal test builds against staging. |
| Any older release | No. Update to the latest release of your channel. |

Until v0.1.0 is published, only prereleases exist and none is a supported release. Release channels and updates are described in [docs/RELEASE-CHANNELS.md](docs/RELEASE-CHANNELS.md).

## Reporting a vulnerability

Please report vulnerabilities privately via GitHub private vulnerability reporting if available. If not available, request a private maintainer contact without publishing exploit details or credentials. See [security architecture and release gates](docs/SECURITY.md). Do not test against production or customer systems without explicit authorization.
