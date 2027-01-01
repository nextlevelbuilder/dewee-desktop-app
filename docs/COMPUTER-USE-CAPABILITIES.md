# Computer Use capability matrix

What the code on `dev` does on each system, and how far each column has been run. It is read from the providers (`crates/provider-macos`, `provider-windows`, `provider-linux`), the broker (`crates/device-host`), the desktop host (`apps/desktop/src-tauri/src/computer_use`) and the CI workflows. It is not a support promise or a release decision. Design and limits are in [Computer Use](COMPUTER-USE.md) and [the crates README](../crates/README.md). Update this page in the change that alters a row.

A command runs only with all of: a broker built with `staging-build` (beta builds), the server's switch for the workspace, the person's opt-in on that computer, and a consented grant. Everything is off by default.

## Where the broker ships

| | macOS | Windows | Linux (X11 and Wayland) | Linux virtual screen |
|---|---|---|---|---|
| Beta build | Yes | Yes, unsigned | Yes | Yes, needs `Xvfb` |
| Public beta and stable | Broker included, refuses every command (`capability_off`) | No broker | Broker included, refuses every command | As Linux |
| Needs | The broker loads on macOS 12.3 or later; screen capture needs 14 or later; Screen Recording and Accessibility permissions | | PipeWire 1.0 or later to load (Ubuntu 24.04, Fedora 40). Wayland also needs the GlobalShortcuts portal (GNOME 48 or later, KDE Plasma) | `Xvfb` installed; runs only while Computer Use on the computer runs |

## What an agent can do

"No" means the broker refuses with `unsupported_environment`, or the provider does not offer it.

| Actions | macOS | Windows | Linux X11 | Linux Wayland | Linux virtual screen |
|---|---|---|---|---|---|
| Capture screen, display, region; list displays | Yes | Yes | Yes | Only the screens the person shared | Yes (one 1280x800 display) |
| Capture one window | Yes | Yes | Yes | No | Yes |
| List apps and windows; open and focus them | Yes | Yes. Opens only programs with windows of their own and the command shells, never elevated | Yes | No | Yes, on that screen |
| Pointer move, click, drag, scroll | Yes | Yes | Yes | Only on shared screens, under a whole-computer grant | Yes |
| Type text and press keys | Yes | Yes | Yes | Yes, under a whole-computer grant. How layouts turn characters into text is not verified | Yes |
| Clipboard read and write (own grant) | Yes | Yes | Yes | Only if the portal and the person allow it | Yes, its own clipboard |
| Grants limited to one app or window | Yes | Yes | Yes | No, whole computer only | Yes |
| Picked folder: list, read, write (each write approved) | Yes | Yes | Yes | Yes | No |
| Background element actions (find, read, press, set value) | Yes, through Accessibility | Classic Win32 controls only | Yes, through AT-SPI | Yes, through AT-SPI | Offered through AT-SPI; no test runs it |
| Background picture of one window of the granted app (own consent) | Yes, macOS 14.2 and later | Yes, unless the broker is elevated | Yes, needs the Composite extension | No | Offered as X11; no test runs it |

Background element actions leave the pointer, keyboard, focus and clipboard alone. A computer runs one at a time and the Gateway queues the rest. Without the stop shortcut, Windows and Linux offer only find, read and the window picture. Toolkits each system can and cannot reach are listed under [Background element actions](COMPUTER-USE.md#background-element-actions).

## Stopping and protections

| | macOS | Windows | Linux X11 | Linux Wayland | Linux virtual screen |
|---|---|---|---|---|---|
| Global stop shortcut | ⌃⌥⌘. Input still runs if it cannot be registered; Stop in Dewee still works | Ctrl+Alt+Shift+., required for input | Ctrl+Alt+Super+., required for input | Bound through the portal and required for input; the person may pick another | The computer's own shortcut stops both |
| Pauses when the person uses mouse or keyboard | Yes while its event watch runs, otherwise best effort | Yes, low-level hooks | Yes with XInput 2, otherwise no | **No** | No person types on that screen |
| Refuses while locked | Yes | Yes, also the secure desktop and screen saver | When the X screen saver reports it is on | Yes (logind); unknown counts as locked | Reads its own display, so locking the computer does not stop it |
| Refuses system permission and sign-in prompts | Yes, and secure input | Yes, UAC and credential prompts | Authentication prompts it can identify | **No**: compositor prompts cannot be seen | Not applicable to the person's prompts |
| Refuses password fields ([limits](COMPUTER-USE.md#typing-and-password-fields)) | Keys while secure input is on; element actions on secure fields | Keys and element actions | Typed text, every key but Tab and Escape, and element actions, where the program publishes an accessibility tree; one that publishes none is typed into | As X11, without the click hold; every middle click is refused | As X11, on that screen |
| Refuses Dewee's own windows | Yes | Yes | Yes | No: every agent's input waits for an open prompt instead | Dewee is not on that screen |
| Access indicator window | Yes | Yes | Yes; the app can tell when it is covered | Yes, but it may be hidden and the app cannot tell | One window tells of both |
| Keep the computer awake (opt-in) | Yes | Yes; a screen saver or organisation lock can still lock it | Yes | Yes | Never |

The virtual screen is **not a security sandbox**: its programs run as the same operating-system user.

## How far each system has been run

- **VM**: CI on a hosted virtual machine or a virtual display, against the real operating-system interfaces.
- **Stand-in**: CI against fakes.
- **Physical**: a run on a person's computer.

| | VM | Stand-in only | Physical |
|---|---|---|---|
| macOS | Provider self-test on a hosted Intel Mac: actions, stop and revoke latency, takeover, region captures, element actions on its own fixtures and on a web page in Chrome and Safari ([workflow](../.github/workflows/computer-use-vm.yml)). Steps the runner's permissions refuse are reported as skipped | Consent and approval dialogs, indicator window | [ADR 0007](adr/0007-device-broker.md) names the owner's MacBook run as the physical evidence. The repository holds no report of which rows it covered, so none is counted here |
| Windows | Provider self-test and broker start on a hosted runner ([workflow](../.github/workflows/computer-use-windows.yml)); indicator and consent prompt on the runner's desktop ([CI](../.github/workflows/ci.yml)) | UAC, lock screen and elevated-window refusals | None |
| Linux X11 | Provider self-test under Xvfb, with and without a window manager and compositor; element actions on a GTK 3 window and on a web page in Chrome; region captures and two monitors; broker against a real Gateway, with a picked folder, ending one grant and element actions ([end to end](../.github/workflows/computer-use-e2e.yml)); indicator under openbox | Real desktop environments, physical monitors | None |
| Linux Wayland | Screen capture from a private PipeWire daemon; portal signals on a private bus | The whole portal flow, input, prompts. No real GNOME or KDE compositor | None |
| Linux virtual screen | Isolation, keys, grants and cleanup beside a second X server ([test](../crates/device-host/tests/virtual_session.rs)); a second installation against a real Gateway: capture, pointer, typing and stop ([end to end](../.github/workflows/computer-use-e2e.yml)) | Indicator and consent turn-taking in the app | None |

Windows and Linux ARM builds of the broker are not produced by the release workflow. Stop latency has no measurement on Windows.
