# Vigil 2 plan: say what is using the machine, and for how long

Status: approved 2026-10-30; implemented on branch `feat/vigil-2` the same day (see §19). Tracked in Nipate Tasks, project **VIGIL**, parent task "Vigil 2: explain what is using the machine". Each section below that ends in **Task N** matches a subtask with the same number.

## 1. Why

On 2026-10-30 the laptop felt slow and Vigil could not say why. What was really happening:

- **Memory, not CPU.** Load was 1.6 on 16 cores, but 13 of 14 GiB RAM were used and 4.6 GiB were in swap. The kernel's swap thread was busy.
- **Firefox held about 7 GiB**, spread over 15 "Isolated Web Content" processes. No single row looked large.
- **Four Vite dev servers held about 2 GiB**, each showing only as `node`.
- **A Docker worker had looped for 55 minutes** at about 40% of one core, with Postgres doing work on its behalf. On a 16-core machine that never trips a CPU alarm.

Vigil lists single processes, colors the top bar by memory-used %, and has no idea of containers, duration or history. So the three real causes stayed hidden.

## 2. Goals and non-goals

Goals:

1. Show usage by **what the user recognises**: an app, a container, a terminal tab, a service. Allow drill-down to process trees.
2. Alert on **real slowdown** (pressure), on **long-running load** and on **steady growth**, in plain sentences.
3. Ship a **`vigil` command-line tool** that answers "what is using my machine, and why is it slow?"
4. Keep optional **history**: in memory per session, or saved to disk, with the trade-offs shown in Settings.
5. Offer an optional **AI explanation**. Off by default, hidden until switched on, any compatible endpoint.
6. Work on **any modern Ubuntu**, with nothing specific to one developer's setup. Developer-first, but usable by anyone.

Non-goals:

- Explaining what happens *inside* an app (for example which SQL query loops). Vigil names the app, container and command. App-specific probes are a possible later add-on (§14), not core.
- Replacing `htop`, `btop` or GNOME System Monitor for raw process browsing. The Processes view stays, but the value is the grouping and the explanations.
- Root access or a system-wide daemon. Everything runs as the user.

## 3. What the platform gives us (verified on Ubuntu 26.04, GNOME Shell 50.1)

| Source | What it gives | Notes |
|---|---|---|
| `/proc/<pid>/cgroup` | the cgroup v2 path of every process | systemd names each one (see §5) |
| `/sys/fs/cgroup/<path>/memory.current`, `memory.swap.current`, `cpu.stat` (`usage_usec`), `memory.pressure` | exact totals per group, including all child processes | readable by the user, including Docker containers under `system.slice` |
| `/sys/fs/cgroup/<path>/cgroup.freeze` | pauses or resumes a whole group | writable by the user for their own app and terminal groups |
| `/proc/pressure/{cpu,memory,io}` | PSI: share of time tasks were stalled (avg10/60/300) | needs Linux 4.20+; Ubuntu kernels have it on |
| `/proc/vmstat` `pswpin`/`pswpout` | swap-in and swap-out rates | separates "swap is used" from "swap is thrashing" |
| `/proc/<pid>/stat`, `status`, `cmdline` | per-process CPU ticks, RSS, swap (`VmSwap`), parent PID, command line | already used by `stats.js` |
| `Gio.DesktopAppInfo` | app name and icon from the `.desktop` ID | for `app-gnome-<id>-<pid>.scope` |
| Docker or Podman API over a Unix socket | container name, image, Compose project and service labels | optional: only if the socket is reachable (user in the `docker` group, or rootless Podman) |

Observed group names on the dev machine:

```
user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-firefox\x2ddevedition-745449.scope
user.slice/user-1000.slice/user@1000.service/app.slice/ptyxis-spawn-0f764db9-….scope
system.slice/docker-2752a63f47209b3b….scope
```

## 4. Architecture

Four parts, sharing one library:

```
            ┌──────────────────────────── lib/ (plain GJS, no St/Clutter) ────────────────────────────┐
            │ cgroups.js  procs.js  pressure.js  naming.js  containers.js  detect.js  history.js  redact.js │
            └───────────────┬───────────────────────────┬───────────────────────────┬──────────────┘
                            │                           │                           │
   gnome/ extension (UI)    │        vigild (user service, optional)      vigil (CLI)
   top bar, menu, card,     │        samples every 2 s, keeps history,    `vigil top|groups|tree|why|history|watch`
   notifications ───────────┴──────► detects, D-Bus org.vigil.Monitor ◄── reads D-Bus when vigild runs,
                                     optional AI calls                    samples directly when it doesn't
```

- **One language: GJS.** GJS ships with GNOME, so Vigil needs nothing extra to install. `stats.js` is already free of UI code, so it becomes the start of `lib/`.
- **The extension works without vigild.** Without it, the extension samples by itself as it does now and shows live grouped data, but no history beyond its own short window. With vigild, it shows what vigild reports and stops sampling itself. extensions.gnome.org won't accept an extension that installs services, so vigild is installed separately (§12) and the extension says so in Settings.
- **The CLI also works without vigild.** It takes two samples one second apart, enough for `top`, `groups` and `tree`. `why` and `history` need vigild and say so plainly if it isn't running.
- **The Conky edition can read from vigild later** (backlog), so both editions share the same data.

## 5. Grouping and naming — Task 1

Each process belongs to exactly one group: its cgroup leaf. Grouping rules, matched against the cgroup path in order:

| Pattern | Kind | Display name | Icon |
|---|---|---|---|
| `app-gnome-<id>-<pid>.scope`, `app-<launcher>-<id>-<pid>.scope` | app | name from `<id>.desktop` (systemd escapes like `\x2d` are decoded) | the app's icon |
| `app-flatpak-<id>-<n>.scope` | app (Flatpak) | Flatpak app name | the app's icon |
| `snap.<name>.<app>-<uuid>.scope` | app (Snap) | snap name | the snap's desktop icon, if any |
| `ptyxis-spawn-*`, `vte-spawn-*`, `gnome-terminal-*`, `konsole-*`, `tmux-spawn-*` | terminal | the tab's top command (e.g. "pnpm dev"), otherwise "Terminal" | terminal icon |
| `docker-<id>.scope`, `libpod-<id>.scope` | container | container name (§6), otherwise the short ID | container icon |
| `*.service` under `user@.service` | user service | unit name without `.service` | service icon |
| `*.service` under `system.slice` | system service | unit name (read-only) | service icon |
| `session-*.scope` | login session | "Session" | — |
| anything else | other | the last path segment, tidied | — |

**Terminals need one more step.** A terminal tab can run several unrelated things, so inside a terminal group Vigil makes **one sub-group per top-level command under the shell**, for example "pnpm dev" and "python train.py" from the same tab.

**Fallbacks:**
- On cgroup v1, or when `/sys/fs/cgroup` can't be read, group by session, then parent process, then executable name. This still merges all Firefox processes into one entry.
- If several groups share a name, add a short suffix (PID or container ID).

**Process tree inside each group:** build the tree from parent PIDs, and show each process's own CPU, memory and swap, plus the subtree total. Show the process title as reported. Some programs (Postgres, nginx, Chrome) write their current role there, for free.

**Limits to show honestly:**
- Processes owned by another user (root, `postgres` in a container) can be seen but not acted on. Mark them "read-only".
- Browser tabs can't be mapped to processes from outside. For Firefox and Chrome groups, show a hint that opens `about:processes` / `chrome://process-internals`.

Tests: saved fixture trees (fake `/proc` and `/sys/fs/cgroup` folders) for each kind above, including escaped names, missing files, races where a PID exits mid-read, and cgroup v1. Run with `gjs -m`.

## 6. Containers — Task 2

- Find the socket: `$DOCKER_HOST`, `/var/run/docker.sock`, `$XDG_RUNTIME_DIR/docker.sock`, `$XDG_RUNTIME_DIR/podman/podman.sock`. Use the first one Vigil can open.
- Call `GET /containers/json` with `Gio.SocketClient` and minimal HTTP code. No `docker` binary needed. Cache the answer and refresh it when an unknown container ID appears.
- Show container name, image, and the `com.docker.compose.project` / `.service` labels. **Group containers under their Compose project**: "devstack (16 containers)" expands to services, then to processes.
- Actions on a container (stop, restart) use the same API and need confirmation. Read-only when the socket isn't reachable.
- Never require the socket. Without it: show the short ID plus the busiest process's command line.

## 7. Pressure and the top-bar color — Task 3

- New default: the pill color follows **pressure**, not usage percentage.
  - **Warning:** memory PSI "some avg60" ≥ 10%, *or* swap-in above 1 MiB/s sustained for 30 s, *or* CPU PSI "some avg60" ≥ 40%.
  - **Danger:** memory PSI "full avg60" ≥ 5%, *or* memory "some avg60" ≥ 30%.
- Keep the existing percentage mode as a setting ("Color by: pressure | usage %") for people who prefer it, and as the fallback when PSI is missing.
- The menu header says in one line what tripped the color and who holds the most memory or swap: "Memory pressure 18%: Firefox holds 7.1 GiB (1.9 GiB swapped)."
- Thresholds are relative (percentages and rates), so they don't depend on how much RAM or how many cores the machine has. All of them are settings.

## 8. Extension UI — Task 4

- **Menu tabs: Apps (default) | Processes.** Processes is today's list, unchanged.
- **Apps view:** one row per group, with icon, name, kind badge (app, container, terminal, service), CPU, memory, swap and a small 10-minute sparkline. Sort by CPU, memory or swap. Show the top N (setting), then "Show all".
- **Expand a row** (click or arrow key) to see sub-groups (Compose services, terminal commands), then processes in a tree. The list is captured when the menu opens and doesn't reorder under the pointer (today's rule, kept).
- **Group actions** (§11) appear on group rows. Process actions stay on process rows.
- **Alert strip** at the top of the menu when a detection is active (§9), with the plain sentence and a "Show" link that expands the culprit.
- **Desktop card:** top groups with app icons instead of top processes, plus the pressure line.
- **Notifications** for detections, at most one per group per 30 minutes, with "Show" and "Ignore this app" buttons. Off switch and quiet hours in Settings.

## 9. Detection: long-running, growth, swap — Task 6

Runs in vigild (or in the extension's short window when vigild is absent). Per group, over a rolling history:

| Rule | Default | Example sentence |
|---|---|---|
| **Sustained load** | ≥ 25% of one core, averaged, for ≥ 10 min | "Container `tasks-identity-worker` (devstack) has used 40% of a core for 55 min." |
| **Growth** | memory up ≥ 500 MiB *and* ≥ 30% over 30 min, roughly steady (not one jump) | "VS Code has grown from 1.2 to 2.4 GiB in the last 30 min." |
| **Swap holder** | under memory pressure, the groups holding the most swap | "Firefox has 1.9 GiB in swap; closing tabs will help most." |
| **Runaway** | ≥ 90% of a core for ≥ 2 min in a single process | "`esbuild` in terminal 'pnpm dev' is using a full core." |
| **New heavy group** | a group that appeared within 5 min and is in the top 3 | "`node scripts/worker.ts` started 3 min ago and is the top CPU user." |

- Each rule has its threshold as a setting and can be switched off.
- "Ignore" is stored by **stable group identity** (desktop ID, container name, or unit name), not by PID or cgroup path, which change between restarts.
- Related groups are linked where the data allows it. When a container is busy and the shared database container is also busy at the same moment, mention both: "…while `postgres` (devstack) was also busy". This uses only timing, no app knowledge.

## 10. History — Task 7

vigild keeps a ring buffer: per group and per system, every 2 s for the last hour, every minute after that. Two modes, chosen in Settings, with the implications shown next to each:

| | Session only (default) | Saved to disk |
|---|---|---|
| Where | memory in vigild | `~/.local/state/vigil/` as hourly JSON-lines files |
| Lost when | logout or vigild restart | retention period passes (setting: 1, 7 or 30 days) |
| Answers "what happened overnight?" | no | yes |
| Disk use | none | shown live in Settings (estimate ~5–20 MB/day at defaults) |
| Privacy | nothing persisted | command lines are stored. Secret masking (§13) runs *before* writing; Settings says this and offers "Clear history now" |

`vigil history --since 2h` and the menu's sparklines read from it.

## 11. Group actions — Task 8

- **Pause / Resume group:** write `1`/`0` to `cgroup.freeze`. Only for groups the user owns. Always confirm, and show a persistent "Paused" badge. Paused apps don't redraw, so the badge says why the window looks frozen.
- **End group:** SIGTERM to every process in the group (keeping the existing stale-PID guard), then offer Kill after 5 s.
- **Container:** Stop and Restart through the Docker/Podman API.
- **Never offered** for system services, the login session, GNOME Shell itself, or anything on the protected list.

## 12. CLI `vigil` — Task 5

```
vigil                      # same as `vigil top`
vigil top [--by cpu|mem|swap] [-n 10]      grouped live view, refreshes until Ctrl-C (or --once)
vigil groups [--kind app|container|terminal|service]
vigil tree <group>         process tree of one group (name, container, or PID)
vigil why                  plain-language summary: pressure, active detections, top holders
vigil history [--since 2h] [--group <g>]   needs vigild with history
vigil watch                stream detections as they happen
vigil explain              AI explanation (only if enabled, §13)
--json on every command, for scripts.
```

- Entry point is `bin/vigil`, a small `gjs -m` script using `lib/`. Shell completion for bash and zsh.
- Output fits 80 columns. Color only when stdout is a terminal, and respects `NO_COLOR`.
- `vigil why` is the headline. On the 2026-10-30 machine it should say, in about 5 lines: memory pressure; Firefox 7 GiB (1.9 in swap); devstack Vite servers 2 GiB; `tasks-identity-worker` 40% of a core for 55 min with `postgres` busy alongside.

## 13. vigild, privacy and AI — Tasks 6 and 9

**vigild** (`bin/vigild`): a systemd user service (`vigild.service`), `gjs -m`. It samples every 2 s, uses well under 1% CPU and keeps its own memory bounded (it reports its own usage in `vigil why --self`). It exposes D-Bus `io.github.kigathi_chege.Vigil` (interface `io.github.kigathi_chege.Vigil1`) with `Snapshot`, `Drill`, `History`, `Action`, `SignalProcess`, `Ignore`, `ClearHistory`, `ExplainPreview`, `Explain` and a `DetectionsRaised` signal, all carrying JSON.

**Secret masking (`lib/redact.js`)** applies before anything is stored, shown in a copied report, or sent anywhere:
- `--password=…`, `--token …`, `--api-key`, `-p<pw>`-style options
- URLs with `user:pass@`
- values that look like keys (`sk-…`, `ghp_…`, `xox…`, long hex or base64 strings)
- `KEY=value` pairs in command lines whose key mentions SECRET, TOKEN, PASSWORD or KEY

Environment variables are never read. Masking has its own fixture tests.

**AI explain (Labs):**
- **Off by default and invisible.** No menu item, no CLI help entry, until Settings → Labs → "AI explanations" is switched on. The Labs page itself is reached from a small "Advanced" link.
- **Any OpenAI-compatible endpoint:** base URL, model and API key (stored in the GNOME keyring through libsecret, never in gsettings). Documented presets: a local Ollama, OpenAI, Anthropic through a compatible gateway, and **Curator** (our gateway) as one example among them, not a dependency.
- **Explicit and visible:** "Explain" opens a preview of the exact JSON that will be sent (a masked snapshot, active detections, 30 min of summarised history), with Send and Cancel. The CLI shows the same preview and asks `[y/N]`, or `--yes`.
- **No background sending, ever.** No automatic explanations on alerts.
- The answer is shown with "Copy". It isn't stored unless history is on disk, and even then only if "Keep AI explanations" is ticked.
- The prompt asks the model to cite the numbers it was given and to say when it is guessing.

## 14. Packaging, sharing and compatibility — Task 10

- `install.sh` grows options: `--extension` (today's behaviour), `--cli` (puts `vigil` in `~/.local/bin`), `--daemon` (installs and enables `vigild.service`), `--all`. `--remove` undoes everything, including history if asked.
- **GNOME versions:** today `shell-version` is `["50"]`. To share with Ubuntu 24.04 LTS users, test and declare 46–50, guarding any API differences. This is the biggest reach decision (see open decisions).
- **extensions.gnome.org:** read the current review guidelines before submitting, including the newer rules on AI-generated code and on extensions that start processes or talk to the network. The verse fetch and the optional AI already touch the network. GitHub releases with the zip, CLI and daemon stay the main channel regardless.
- **Later:** a `.deb` (or PPA) carrying the CLI, the daemon and the extension; the Conky edition reading from vigild.
- README: document every permission Vigil uses, what it reads, what it never reads (environment variables), and what goes over the network and when.

## 15. Testing matrix — Task 11

- **Fixtures** for every group kind, both cgroup versions, missing PSI, no Docker socket, rootless Podman, Snap and Flatpak apps, and processes exiting mid-scan.
- **Scenario tests** that replay recorded samples and check detections fire with the expected sentences: the 2026-10-30 incident, a slow leak, a compile spike that must *not* alert.
- **Headless shell test** (existing `gnome/tests/headless.sh`) extended to open the Apps view, expand a group and capture screenshots.
- **Real machines:** Ubuntu 26.04 (Wayland), Ubuntu 24.04 (if supported), an X11 session, a machine without Docker. Check vigild's own CPU and memory over 24 h.

## 16. Phases and order

| Phase | Tasks | Delivers | Shareable on its own? |
|---|---|---|---|
| 1. See it | 1 Grouping & naming, 2 Containers, 3 Pressure, 4 Extension Apps view, 5 CLI (live commands) | grouped menu with drill-down and icons, honest color, `vigil top/groups/tree` | yes |
| 2. Remember it | 6 vigild + detection, 7 History modes, 8 Group actions | alerts for long-running and growing load, `vigil why/history/watch` | yes |
| 3. Explain it | 9 AI explain (Labs) | opt-in explanation from any compatible endpoint | yes |
| Throughout | 10 Packaging & compatibility, 11 Testing matrix | install, docs, reach | — |

Dependencies: 2, 3, 4 and 5 need 1. 6 needs 1 and 3. 7 and 9 need 6. 8 needs 1 and 4. 10 and 11 run alongside and close last.

## 17. Settings added (summary)

Color by (pressure | usage %), pressure thresholds; menu default view (Apps | Processes), group sort, groups shown; detection rules on/off and thresholds; notifications on/off and quiet hours; ignored groups list; history mode, retention and "Clear history now"; container socket (auto | path | off); Labs: AI on/off, endpoint, model, key, keep explanations.

## 18. Owner decisions (2026-10-30)

All five recommendations accepted:

1. **GNOME 46–50 are supported** (Ubuntu 24.04 LTS and newer). Compatibility work happens in Phase 1, alongside Tasks 1 and 4, and is verified under Task 10.
2. **History is stored as JSON-lines files**, one per hour, compacted hourly, under `~/.local/state/vigil/`. No SQLite or GDA dependency.
3. **History defaults to session only.** Saving to disk is opt-in.
4. **Notifications are on by default**, at most one per group every 30 minutes, with quiet hours and an off switch.
5. **The name stays "Vigil".** Check for clashes on extensions.gnome.org and in Ubuntu packages before the first public release (Task 10).

## 19. As built (2026-10-30)

- Everything in §4–§15 is implemented on `feat/vigil-2`. `gnome/tests/run-all.sh --slow` runs every check.
- **Differences from the plan:**
  - The bus name is `io.github.kigathi_chege.Vigil`.
  - vigild samples groups every 5 s while idle and fresh on request, which measured 0.7% of a core and 50 MB.
  - Notifications come from vigild when it runs and from the extension when it doesn't, never both.
- **Lesson:** `core/` must not use top-level `await`. Inside a module's asynchronous evaluation, a GLib main loop never runs promise callbacks, and a pending top-level `await` busy-polls the loop.
- **Not yet verified:**
  - GNOME 46–49 (only API guards; tested on 50).
  - A 24-hour vigild soak.
  - A live AI endpoint (tested against a fake one).
  - The Conky edition reading from vigild (backlog).
- **extensions.gnome.org** now rejects AI-generated extensions: submitters must be able to explain their code. Decide before submitting; GitHub releases are unaffected.
