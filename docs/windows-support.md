# Native Windows support

**Status: proposal.** Sno Station runs on Linux and macOS, and on Windows through
WSL2. It does not yet run natively on Windows. This document lists what blocks
native Windows, proposes a shared design, and splits the work into review-sized
pieces so it can land without weakening the Linux and macOS paths.

## What works today

- Inside WSL2, the Linux installer and all programs run in the Linux environment.
  Windows agents outside WSL are not connected.
- Native Windows 10/11 terminals (PowerShell, `cmd.exe`, Git Bash) are not
  supported. The installer in `sno-ai/sno-cli` rejects operating systems other
  than Linux and macOS, and no Windows release assets are published for `sno`,
  Sno Reach, or the three small utility programs.
- WSL2 needs Windows 10 version 2004 or later (or Windows 11) with virtualization
  enabled. Older managed machines cannot use the WSL2 path at all.

## What blocks native Windows

### Distribution and launcher

- `sno-ai/sno-cli` publishes `sno` archives for Linux x86-64/ARM64 and macOS
  Intel/Apple silicon only. `products.json` lists the same four platforms.
- The shell installer checks `uname -s`/`uname -m` and exits on anything else.
- The `sno` crate launcher uses Unix `exec` and permission bits and calls `sh`.
- Sno Station release assets for `reach` are Linux/macOS only. `heartbeat`,
  `report-time`, and `subscription-quota-check` ship as Bash programs.
- A native Windows install needs a Windows `sno` entry point, a PowerShell or
  executable installer, Windows release assets, PATH setup, update support, and
  an uninstaller that keeps the same state-preservation rules as the Unix
  installer.

### Shell programs: Reach, heartbeat, report-time, subscription-quota-check

These programs are written in Bash/Perl and rely on tools that are not part of
Windows:

- **Reach** (`apps/reach`): `bin/sno-reach` and `lib/reach-*` are Bash/Perl
  wrappers around a Rust network helper and mblaze C tools. The program
  requires Bash 5, Perl with `POSIX`, GNU `realpath`/`find`/`stat`/`sed`,
  `sha256sum`, `timeout`, `readlink`, `flock`, and `jq`; the tmux channel also
  needs `tmux`. `apps/reach/guide/agent-reach.md` currently says: "Windows: run
  inside WSL; the Windows side is not supported."
- **Heartbeat** (`apps/heartbeat/bin/heartbeat`): uses `flock` for record and
  entry locks, `/proc` for process and file-descriptor inspection, Perl
  `POSIX::setsid()` to detach ticks, GNU `date -d` for time zones and repeats,
  `tmux` to type into live conversations, and `jq` for agent JSON streams.
- **Report-time** and **subscription-quota-check**: the same Bash, GNU
  coreutils, `flock`, and `jq` assumptions. The Makefiles and packaging scripts
  also need GNU make, Bash, `mktemp`, `tar`, and `sha256sum`.

### Memory packages and agent hooks (TypeScript/Node)

Most of the memory engine is Node/TypeScript and already has a few
`process.platform === "win32"` guards, especially around directory fsync and
permission checks. The remaining Unix assumptions are concentrated:

- **Agent process inspection** (`packages/memory/config/agent-state.ts`,
  `agentProcessIdentity`, `observedProcess`, `inspectProcess`): reads
  `/proc/<pid>/stat`, `/proc/<pid>/exe`, `/proc/<pid>/cmdline`, and
  `/proc/<pid>/environ`; splits `PATH` on `:`; resolves executables without
  Windows `PATHEXT`/`.exe`/`.cmd` handling; and reports "agent process start
  inspection unsupported on this platform" on non-Linux.
- **Sidecar transport and locks** (`packages/memory/src/contract/profile.ts`,
  `packages/memory/src/sidecar/server.ts`): binds a Unix-domain socket at
  `~/.sno/station/sidecar.sock`, locks a sidecar `.lock` file with
  `O_NOFOLLOW` and `fs-native-extensions.tryLock`, and removes stale socket
  files. Windows needs a named pipe or loopback endpoint with the same
  single-instance and ownership guarantees, and a lock strategy verified on
  NTFS.
- **Hook commands** (`packages/memory/config/coding-skin.ts`): hook commands
  are built with POSIX single-quote quoting and written into each agent's
  settings as `'<sno path>' memory hook ...`. Windows hosts may invoke hooks
  through `cmd.exe`, PowerShell, or Git Bash and need the right executable
  quoting/path form, while `isCodingSkinHookCommand` must still recognize and
  replace hooks installed by an older path.
- **Path and filesystem details**: `isTemporaryDirectory` is duplicated in the
  `apps/mem-*` packages and compares paths after `realpath`; Windows paths are
  case-insensitive and may use different drive-letter casing. Atomic replace,
  file modes, CRLF-preserving config edits, and BOM handling need explicit
  tests on Windows.
- **Build and test tooling**: several package scripts call `bash`, `make`,
  `mktemp`, and `chmod`. Native Windows development needs a Node-only build
  path (or a documented Git Bash prerequisite) and a Windows CI job.
- **Agent integration**: Claude Code, Codex, Cursor, Gemini, Hermes, OpenClaw,
  and OpenCode can run natively on Windows, but their CLIs are often `.cmd`
  shims. Spawning, quoting, process trees, and terminal wake-up adapters
  (Reach) must work with those shims without routing through a shell string.

## Proposed design

1. **One platform layer, used by every program.** Add a small TypeScript/Node
   platform module for path roots, executable resolution (`PATHEXT`, `.cmd`
   shim to its JS entry or `node.exe`), process identity and ancestry, file
   locking, atomic replace, detached background spawn, hook command quoting, and
   terminal/notification adapters. Keep POSIX implementations unchanged and
   select the Windows implementation by `process.platform`.
2. **Native Windows distribution.** Publish Windows builds of `sno` and the
   programs from `sno-ai/sno-cli` and the Sno Station release pipeline, with a
   PowerShell bootstrap (`install.ps1`) and an optional self-contained
   `sno.exe` installer. Install per-user (no administrator rights), verify a
   published SHA-256 digest before extracting, add the install directory to the
   user PATH, and keep state in the existing profile layout under the user's
   home directory.
3. **Port the shell programs or give them Node implementations.** The repo is
   already TypeScript-first. A Node implementation of heartbeat, report-time,
   and subscription-quota-check can share the existing CLI and JSON output
   contracts and run on every platform; on Windows it would replace `flock`
   with a lock directory/file protocol, `/proc` checks with the platform
   layer, `POSIX::setsid` with detached `spawn`, and `tmux` with agent-native
   hook/terminal adapters. Keeping the Bash programs for POSIX avoids breaking
   current package archives during the transition.
4. **Reach on Windows.** Replace or wrap the Bash/Perl/mblaze/tmux pieces with
   the platform layer: loopback or named-pipe mail/transport, a Windows input
   adapter for waking conversations, and Windows binaries for `reach-net`.
   Keep the existing address book and mailbox formats so a WSL2 mailbox can be
   moved into a native Windows profile.
5. **Windows agent setup and hooks.** `sno setup` should detect Windows agent
   installs and their config directories, write Windows-safe hook commands,
   install skills, and verify each integration with `sno doctor`. Hook
   ownership detection must recognize both old and new quoting forms.

## Suggested delivery order

Each step below is intended to be one pull request.

1. **Windows CI and platform tests.** Add a Windows job (Node 22/24) that runs
   build, typecheck, and the unit tests of the TypeScript packages. Document
   any current failures as skip/xfail only where the fix is in a later step.
2. **Memory sidecar and hooks.** Implement the Windows sidecar endpoint/lock
   and hook command form; add tests for quoting, path casing, atomic replace,
   and agent process inspection on Windows using a PowerShell/CIM or native
   helper. Fix `agent-state.ts` ancestry checks to resolve `.cmd`/`.exe`
   shims and use the platform layer instead of `/proc`.
3. **Small programs.** Add a Node implementation (or Windows port) of
   heartbeat first, keeping its CLI/JSON contract and current tests, then
   report-time and subscription-quota-check. Add Windows tests for locking,
   time zones, due tasks, and detached agent starts.
4. **Reach.** Port the wrapper and transport pieces and add a Windows wake-up
   adapter. Add a two-agent end-to-end test on one Windows machine and a
   cross-machine test with Linux/macOS.
5. **Installer and packaging.** Publish Windows binaries/assets, add the
   PowerShell bootstrap and update/uninstall flows, verify SHA-256 digests,
   and update `products.json`, release scripts, and docs.
6. **Documentation and support matrix.** Update README and translated READMEs
   with the supported Windows versions, install steps, limitations, and the
   WSL2 fallback.

## How to test the finished feature

On a clean Windows 10 2004+ or Windows 11 machine, with Claude Code and Codex
installed natively:

1. Install with the Windows installer; confirm `sno --version` and `sno doctor`
   succeed without WSL or Git Bash.
2. Connect two agents with `sno setup`; confirm both hooks run, memory is shared
   across sessions, and the sidecar survives an agent restart and a computer
   reboot.
3. Run `sno heartbeat --due-set ...`, close the agent, wait for the due time,
   and confirm the agent starts with the saved conversation/context and the
   result is recorded.
4. Send a Reach message and run `sno reach pair`; confirm the second agent is
   woken and replies.
5. Uninstall and confirm only installer-owned files and hooks are removed while
   memories, messages, and settings are preserved by default.

The existing Linux and macOS test suites and the WSL2 install path must stay
green throughout.

## Open questions

- What is the minimum supported Windows version: Windows 10 2004+, Windows 11,
  or also Windows Server? Is Windows ARM64 in scope?
- Should the Windows installer be an `.exe`, a PowerShell script signed for
  SmartScreen, or both? Is code signing available for releases?
- Should background processes use a per-user background process, a Windows
  service, or Task Scheduler for timed work?
- Should Reach use named pipes or loopback-only HTTP for its local transport?
- For the three small Bash programs, do we keep two implementations (Bash on
  POSIX, Node on Windows) or unify on Node for every platform?
- Which agents are required for the first Windows release: Claude Code and
  Codex only, matching the current WSL2 validation, or all six?
