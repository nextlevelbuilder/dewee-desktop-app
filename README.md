# Dewee Desktop and Dewee Chat

**An open-source, agent-native collaboration app for Dewee: desktop, web and mobile PWA.**

Dewee client is designed to be the everyday collaboration surface for teams: chat, tasks, agent runs, approvals, knowledge, remote development environments and controlled Computer Use across Dewee Desktop (macOS, Windows, Linux) and Dewee Chat (chat.dewee.sh, including mobile PWA).

> Status: first stable preview. The desktop app and the Dewee Chat web client are built and released from this repository. The first stable release, v0.1.0, is being prepared in [#411](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/411); until it is published, only prereleases are available. The MVP milestone gates have not passed yet: [milestone evidence](plans/EVIDENCE.md) lists G1 as blocked and the other gates as not tested. Features without a working server path are shown as unavailable with the reason. API names, performance targets and integrations in the documents are proposals until implemented and tested.

## What we are building

- Human-to-human, human-to-agent and agent-to-agent collaboration in shared rooms and private conversations.
- First-time onboarding through Dewee SSO and native guided workspace setup, without prior Dewee knowledge.
- Native MCP host: interactive MCP Apps, durable Tasks, forms and version-negotiated protocol support.
- Portable Agent Plugins packaging with Claude and ChatGPT/Codex compatibility adapters.
- Federation-ready architecture for future explicit cross-workspace rooms, DMs and shared agents/resources.
- An actionable inbox for work, decisions and approvals, rather than another stream of unread messages.
- DevBox Workbench: a resizable right sidebar for remote terminal/TUI and structured coding-agent chat, with session-aware handoff and artifacts.
- Planned collaborative, delegated and isolated Computer Use, capability-based macOS/Windows/Linux, scoped resources and explicit consent/revocation through a separate broker.
- Plugin-first architecture: built-in modules and third-party declarative extensions share versioned contribution contracts.
- Simultaneous web/PWA and macOS, Windows and Linux desktop releases from the same application core (signed on macOS and Windows; see [Download and install](#download-and-install)); native iOS/iPadOS and Android develop in parallel in [dewee-mobile-app](https://github.com/nextlevelbuilder/dewee-mobile-app) with independent release gates. Hosted, dedicated and self-hosted connections.

This is a new project, not a fork. Dewee is the authoritative service for identity, authorization, orchestration and shared data. The client does not embed a second agent gateway.

## Group chat on web and desktop

When your workspace supports rooms, open **Chat** and select **New room**.
Choose people and agents by name, then send a message. Mention one or more
agents with `@` to ask for help. Ordinary messages stay between people.
Choose **Members** to change the roster or the history a new member can see.
If you rejoin a room, select it again or choose **Check again** on the open
screen. The room shows the history allowed for returning members.
For a private conversation with one other person, start a direct message.

Both clients show the same conversations and read positions after reconnecting.
The group sees progress. The requester opens approvals in Inbox and receives
the private result in the conversation. If your account signed in before rooms
became available, sign in again to grant access.

## Download and install

Desktop installers are attached to each release on the [Releases page](https://github.com/nextlevelbuilder/dewee-desktop-app/releases). Stable releases are tagged `vX.Y.Z`; `-rc.N` tags are public betas and `-beta.N` tags are internal builds. See [release channels](docs/RELEASE-CHANNELS.md) for what each channel ships. Dewee Chat at chat.dewee.sh is the browser client and needs no download, but sign-in there is still switched off in production; whether it is switched on for v0.1.0 is an open decision in [#411](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/411). The web build attached to a release (`dewee-chat-web-*.tar.gz`) is for deployments.

Computer Use is planned and off by default: it needs a server switch that is on only in staging, plus your consent on the device (see [Computer Use](docs/COMPUTER-USE.md)). The Computer Use notes below say what it will need where it ships.

| OS | File | Requirements | Signing |
| --- | --- | --- | --- |
| macOS | `Dewee_<version>_universal.dmg` | Apple silicon or Intel. The app declares macOS 10.13 as its minimum (the Tauri default; the repository sets none), and releases are built on a macOS 15 runner; older versions are not tested. Computer Use, when available, captures the screen only on macOS 14 or later. | Signed with a Developer ID and notarized; the release fails if Gatekeeper rejects the app or the disk image. |
| Windows | `Dewee_<version>_x64-setup.exe` (recommended), or `.msi` on stable releases | 64-bit Windows with the Microsoft Edge WebView2 runtime. If WebView2 is missing, the installer downloads it, which needs an internet connection. Computer Use is not available on Windows: Windows builds ship no device broker. | Authenticode-signed (SSL.com) on public betas and stable releases; internal beta builds are unsigned. |
| Linux | `.AppImage`, `.deb` or `.rpm` (x86_64) | Built on Ubuntu 22.04; needs WebKitGTK 4.1 and a running Secret Service (GNOME Keyring or KWallet), without which sign-in is refused ([desktop sign-in](docs/DESKTOP-SIGN-IN.md)). Some minimal desktops and window managers do not start one; install and start GNOME Keyring or KWallet first. Computer Use, when available, needs PipeWire 1.0 or later (Ubuntu 24.04, Fedora 40 or later); on older systems the rest of the app works. | Not signed in a way the OS checks. The `.sig` files are update signatures for the in-app updater, not package signatures. |

What to expect when installing:

- **macOS:** open the disk image and drag Dewee to Applications. Because the app is notarized, macOS opens it after the usual confirmation for apps downloaded from the internet. When Computer Use is available, it needs Screen Recording and Accessibility, which you grant in System Settings.
- **Windows:** the setup installer installs for the current user and needs no administrator rights. Microsoft SmartScreen can still warn about a signed installer that few people have downloaded yet. Check that the publisher shown is the one you expect before you choose **Run anyway**. The `.msi` (stable only) installs for every user of the machine, and is meant for managed deployment.
- **Linux:** install the `.deb` or `.rpm` with your package manager (for example `sudo apt install ./Dewee_<version>_amd64.deb`), or make the AppImage executable and run it.

Public betas (`-rc.N`) use the same app identity as stable, so they install over stable. Internal beta builds are a separate app, **Dewee Beta**, that installs beside stable and signs in to staging.

### Updates

The desktop app checks for updates about 20 seconds after launch and from Settings, downloads in the background, verifies the update signature, and installs only when you choose **Restart to update**. A build follows its own channel, with one exception: each stable release is also published to the public beta channel when it is newer than the latest public beta, so public beta (`-rc.N`) installs move on to stable. Details: [release channels](docs/RELEASE-CHANNELS.md#updates).

- **macOS** and the **Windows setup installer** update themselves.
- **Linux AppImage** updates itself. **`.deb` and `.rpm`** installs do not: download the newer package from the Releases page and install it with your package manager. There is no package repository yet.
- **Windows `.msi`:** do not use **Restart to update**. The app still offers it, but the update it installs is the per-user setup installer, and running that over an MSI install has not been verified; it may add a second, per-user copy beside the MSI one. Update an MSI install by installing the newer MSI.

### Uninstall

Sign out of each account before uninstalling (**Sign out of this account** in Settings), so the saved sign-in is revoked and deleted from the OS secure store (macOS Keychain, Windows Credential Manager or Linux Secret Service). If the sign-in screen lists an account whose server your organization no longer allows, remove it there with **Sign out and remove**.

- **macOS:** quit Dewee and move it from Applications to the Trash.
- **Windows:** Settings → Apps → Installed apps → Dewee → Uninstall.
- **Linux:** remove the package with the package manager you installed it with, or delete the AppImage file.

### Changelog

There is no `CHANGELOG.md`. Each release's notes on the [Releases page](https://github.com/nextlevelbuilder/dewee-desktop-app/releases) are the changelog: they are generated by [git-cliff](cliff.toml) from the Conventional Commit titles merged since the previous release (for a stable release, since the previous stable tag).

## Start here

**Experience criteria (proposed for review):** [UX/AX standards](docs/UX-AX-STANDARDS.md) captures Telegram-inspired responsiveness, smart defaults, intuitive permissions, agent-native actions and measurable milestone acceptance.

**Execution priority:** [MVP roadmap](plans/MVP.md), [gap audit](docs/MVP-GAP-AUDIT.md) and [milestone evidence](plans/EVIDENCE.md). Track implementation in [Dewee client #1](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/1) and the upstream coordination epic.

| Document | Purpose |
| --- | --- |
| [Decision brief](DECISIONS.md) | Product and architecture choices; decisions still gated on evidence |
| [Onboarding](docs/ONBOARDING.md) | First-party SSO, create/join, guided setup and recovery |
| [Cross-workspace collaboration](docs/FEDERATION.md) | Shared rooms, DMs, grants, compliance and relay |
| [Native MCP](docs/MCP.md) | Modern protocol, Apps, Tasks, MRTR, forms and authorization |
| [Plugin compatibility](docs/PLUGIN-COMPATIBILITY.md) | Portable packages and vendor overlays |
| [Clarkcant research](docs/CLARKCANT-RESEARCH.md) | Widget host and conversation patterns |
| [Product requirements](docs/PRD.md) | Scope, user journeys, feature acceptance criteria |
| [Architecture](docs/ARCHITECTURE.md) | Boundaries, components, data ownership, repository layout |
| [API and data contracts](docs/CONTRACTS.md) | Proposed HTTP, events, schemas, auth and error handling |
| [Realtime and storage](docs/REALTIME.md) | Delivery, offline sync, queues, cache and media |
| [Infrastructure](docs/INFRASTRUCTURE.md) | Deployment profiles, sizing, SLOs, operations |
| [Release channels](docs/RELEASE-CHANNELS.md) | Beta, public beta and stable channels, signing and in-app updates |
| [macOS signing](docs/MACOS-SIGNING.md) | Developer ID signing, notarization secrets, owner checklist |
| [Extension platform](docs/EXTENSIONS.md) | SDK, lifecycle, permissions, distribution and profiles |
| [DevBox Workbench](docs/DEVBOX.md) | Remote TUI, structured agent chat, sessions and compute isolation |
| [Computer Use](docs/COMPUTER-USE.md) | Device broker, grants, platform providers |
| [Computer Use capability matrix](docs/COMPUTER-USE-CAPABILITIES.md) | What works on each system and how far it has been run |
| [Security](docs/SECURITY.md) | Threat model, controls and release gates |
| [UX specification](docs/UX.md) | Screen flows, layouts and interaction states |
| [Implementation plan](plans/IMPLEMENTATION.md) | Dependency graph, work packages, phase gates |
| [Dewee integration](docs/DEWEE-INTEGRATION.md) | Upstream capabilities and required changes |
| [Research references](docs/REFERENCES.md) | Public technical sources and provenance |

## License

Apache-2.0. See [LICENSE](LICENSE). This applies to original Dewee client material in this repository; it does not relicense Dewee or any upstream projects. Contributions must have compatible rights and retain applicable notices.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Report vulnerabilities privately according to [SECURITY.md](SECURITY.md).

Planned independent capability program: [Multimodal Live Workspace](docs/MULTIMODAL-LIVE-WORKSPACE.md) · [Epic #212](https://github.com/nextlevelbuilder/dewee-desktop-app/issues/212).
Post-MVP direction: [Adaptive Intelligence & Effortless UX](docs/ADAPTIVE-INTELLIGENCE.md). Planning, independent capability gates.
