# Computer Use: Gateway to broker, end to end

A real Dewee Gateway, the Device Broker from this repository on an Xvfb X11 session with a real
secret service, and a scripted model. The harness enrols the device, attaches it, grants and
refuses consent, takes a screenshot, clicks, types, stops (from the app and with the global
hotkey), turns the server switch off and on, checks the workspace policy and its rules on the
device (where the Gateway has them), signs out and removes the device. It runs against Gateways
with and without the policy.

Three parts are stood in for: the control plane (the harness signs the Gateway's provisioning
calls), the desktop host (the harness speaks the broker's stdin and stdout, consent and Stop
included) and the model. A pass here is CI or VM evidence. It says nothing about the desktop app,
Wayland, macOS, Windows or a person's takeover of the mouse and keyboard.

## Run it

On Ubuntu 24.04 (X11 tools; the desktop app is not needed):

```bash
.github/scripts/apt-install.sh libpipewire-0.3-dev libdbus-1-dev clang pkg-config \
  xvfb openbox xterm xdotool dbus gnome-keyring
cargo build --manifest-path crates/Cargo.toml -p dewee-device-host --features staging-build
DEWEE_E2E_BROKER_BIN="$PWD/crates/target/debug/dewee-device-broker" \
DEWEE_E2E_GATEWAY_IMAGE=ghcr.io/nextlevelbuilder/dewee:beta \
DEWEE_E2E_POSTGRES_DSN='postgres://user:password@127.0.0.1:5432/db?sslmode=disable' \
  tests/e2e/computer-use-gateway/session.sh --out /tmp/computer-use-e2e
```

| Variable | Meaning |
| --- | --- |
| `DEWEE_E2E_BROKER_BIN` | The broker, built with `--features staging-build`. Required. |
| `DEWEE_E2E_GATEWAY_IMAGE` | Gateway image to run with Docker on the host network. |
| `DEWEE_E2E_GATEWAY_BIN` | A local Gateway binary instead of an image. |
| `DEWEE_E2E_POSTGRES_DSN` | An empty PostgreSQL database with pgvector. Without it the Gateway runs on SQLite, which the binary must be built for. |
| `DEWEE_E2E_MIGRATIONS_DIR` | Migrations for a local binary on PostgreSQL. |
| `DEWEE_E2E_DISPLAY` | X display to create (default `:97`). |

`session.sh` gives the run a throwaway home, D-Bus session and keyring, so your own keyring is not
touched. The run exits non-zero if any check fails or is skipped. A line marked `GAP` is a
shortcoming the run observed on a path that still works.

The output directory holds `summary.json`, what the model was offered and received
(`model-*.json`), the broker's IPC transcript with relay keys redacted, the stored capture and the
logs. The last check, which also runs after a failed run, searches all of it for the run's keys and
tokens and deletes any file that holds one; the workflow uploads nothing unless that search ran.
