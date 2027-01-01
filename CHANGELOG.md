# Changelog

## Unreleased

- Dewee Desktop, in builds that pin certificates: when a pinned server's certificate stops matching, or this computer stops trusting it, while you are signed in, the app now says so and offers **Review certificate**, instead of acting as if the server did not answer. You stay signed in.

- Computer Use, still off by default: text typed after the agent presses a button or sets a field in the background now waits for what that may have opened, so it does not land in a password field that has just taken the focus. On Windows, typing also recovers without a restart after UI Automation could not be started once.

- Computer Use on Windows, still off by default: a busy computer no longer gets ordinary typing refused as if it were into a password field. The broker's log now names the check behind such a refusal.

- Start a five-minute personal voice session from an existing chat when the server enables it. Review microphone sharing first, mute or end the call, and return to chat without saving captions.

- Record, review and attach a voice note in chats that support attachments. Play local audio and video before sending or while the sent file remains on this device.
- Type `@` or `$` to insert a visible agent or app name without changing the recipient or opening an app.
