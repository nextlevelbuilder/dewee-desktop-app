# VM/CI results (GitHub-hosted runners, not physical)

Raw JSON from the workflow `.github/workflows/cu-p0-vm.yml`, one directory per
run id and job. Everything here is **VM/CI evidence**: GitHub-hosted virtual
machines driving fixture windows the spike launched itself. None of it is a
physical-machine measurement. Runs are at
`https://github.com/nextlevelbuilder/dewee-desktop-app/actions/runs/<run id>`.

## Reported runs

| Run | Commit | Jobs used | Cua Driver binary (SHA-256) |
| --- | --- | --- | --- |
| 47083586924 | `d5ad163` | `windows-native`, `windows-cua` | `8d121eb4bd3b67591a7854619cfc07c1e959446d889ca6cbb47175579580f976` (Windows, pinned 1.97.1 toolchain, `rego` off) |
| 47100203759 | `a3fbffe` | `linux-x11`, `linux-wayland` (native AT-SPI) | none |
| 47084728077 | `ae77a70` | `linux-cua`, `macos-native` (attempt 1) | `e3c43af94ac1855776ff0dd894978a7c0b4e043299c54e8361d8a1df46fbd7c4` (Linux) |
| 47084359991 | `fa1b535` | `macos-cua` (Cua `mcp --direct`) | `02660ed12751a7c2bbf68e728ca610fe20d9e9ab16bb3ecff7bd42998e3b753f` (macOS) |

Electron fixture: Electron 45.6.0, `electron.exe` SHA-256
`e44a7759dfcba569c1545b6ff252b3a3529ad16be8028169df6b0eb83fe9cd61`.

## Superseded runs (kept for the record)

| Run | Commit | Kept files | What it showed, and why it is superseded |
| --- | --- | --- | --- |
| 47075234611 | `cee5d34` | Windows native, Linux | Windows native Electron K2 reported 3 survivors: older processes with a reused parent pid, not spike children. K2 now counts only children created after the trial started (`570ff27`) and records each exclusion (`3dbe2af`). |
| 47076555432 | `570ff27` | Windows native and Cua, Linux | Windows Cua binary `9892ee20f4b4dad8466566fb98ad18a2b684d15e1e3daa9947d7c6ed651731cf`: all-black opaque full cover refused 10/10, corner and click-through covers leaked 10/10. WinUI fixture exited with `0xC000027B` (no XAML metadata provider); macOS K3 counted unreaped zombies. |
| 47077808859 | `fdbf63b` | Windows native | First run with the WinUI fixture working. Later harness supersedes it. |
| 47081244242 | `3dbe2af` | Windows native, Linux native and Cua, macOS native | Windows native Electron: **one set value under the in-page modal changed the text** (reported). Linux Cua tree 0/100 and workflow 15/30 were harness artefacts (tree check required more than 3 nodes; workflow relied on an argument the Cua adapter ignores), fixed in `3d7e9e1`. macOS Cua timed out at MCP `initialize` (Cua's default daemon proxy), fixed by `--direct` in `fa1b535`. The ETW summary undercounted process starts per image and the strace parser missed split `execve` lines (so `cua-driver` was not listed), fixed in `d5ad163` and `ae77a70`. |
| 47084728077 | `ae77a70` | Linux X11 native (attempt 1; the run page now shows attempt 2, a re-run of the Linux native jobs) | Linux native X11, with the same success and refusal counts as the reported run; its Wayland job failed twice because GTK started before the compositor's socket existed, fixed in `a3fbffe`. |

Cancelled without results: 47073534475, 47074554043, 47074580165,
47079265887, 47079997731, 47082753774, 47083847410.

## Limits

- Windows: `windows-2025`, build 26100, one 1024x768 display, 4 logical CPUs, elevated runner account.
- Linux: `ubuntu-24.04`, Xvfb 1920x1080 with mutter 46.2 (X11) or `mutter --headless` (Wayland), an AT-SPI bus, no GNOME Shell and no KDE. Wayland has no per-window capture and no focus probe in the spike.
- macOS: `macos-15`, SIP disabled, Accessibility and Screen Recording pre-granted by the image. No egress trace.
- The egress JSON lists traffic of runner processes that started before the trace (the GitHub runner agent). Those are GitHub infrastructure, not the spike.
