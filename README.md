# Vigil

Keep watch over your machine, with a daily Bible verse. System monitoring for the Linux desktop, in two editions:

- **GNOME Shell extension** (`gnome/`), with the **`vigil` command** and the **vigild** background service: for Ubuntu and other GNOME desktops, including Wayland. What is using the machine by app, container and terminal tab, alerts for what goes on too long, and pause, resume, end or kill from the top bar.
- **Conky** (`conky.conf`, `lua/`): the original, for X11 desktops.

## GNOME edition

![Apps view with an alert](docs/gnome-apps.png)

Vigil shows what is using your machine **by the things you recognise**: apps, containers, terminal tabs and services, not 40 rows called “Isolated Web Content”. It tells you when the machine is really struggling, and it notices things that only show up over time, like a worker stuck in a loop for an hour or memory that keeps creeping up.

- **Top bar:** a pill that is **green**, **amber** or **red**. By default it follows *pressure*: how much of the last minute programs spent stalled waiting for memory or a CPU, which is what “slow” actually means. (Usage percentages are still available, and are used automatically where the kernel has no pressure data.) The menu’s first line says what tripped it and who is responsible: “Memory pressure 18%: Firefox holds 5.7 GB (2.8 GB in swap).”
- **Apps view:** one row per app, container, terminal tab or service, with its icon, CPU, memory, swap and a sparkline. Containers from the same Compose project are grouped. Sorting follows the trouble (memory when memory is the problem, CPU otherwise), or pick CPU, Memory or Swap.
- **Drill down:** the arrow beside a row opens it: a Compose project into its containers, a terminal tab into each command you started (`pnpm dev`, `python train.py`), and anything into its process tree. Processes owned by other users are shown as read-only.
- **Actions:** pause or resume a whole app or terminal tab (with the kernel’s cgroup freezer), end or kill it, stop or restart a container. Single processes keep Pause, End and Kill. Desktop essentials, system services and other users’ processes are never offered actions. Everything asks for a second click unless you turn that off.
- **Alerts:** long-running load, steady memory growth, a process on a full core, what holds the swap under pressure, and something new that is already among the heaviest. Each is one plain sentence, in the menu and as a notification (at most one per app every 30 minutes, with quiet hours). “Ignore” silences an app for good.
- **Processes view:** the original per-process list, still there.
- **Desktop card** with the top apps and their icons, and the **verse of the day**. It’s a real widget now: drag it to move, use the bottom-right handle to resize, and it stays above desktop icons but below app windows. Position and size are remembered; “Reset position” in Settings → Desktop puts it back to the corner.

![Drill-down into a terminal tab](docs/gnome-drilldown.png)

### The `vigil` command

```
vigil                 same as `vigil top`: grouped, live, in the terminal
vigil why             plain-language summary: pressure, alerts, the biggest holders
vigil tree firefox    one group's sub-groups and process tree (a name, part of one, or a pid)
vigil groups --kind container
vigil history --since 12h [group]
vigil watch           alerts as they happen
vigil act devstack restart
vigil ignore slack    never alert on it
vigil status          one line; exit code 0/1/2 for normal/warning/danger
```

Every command takes `--json`. Colors follow `NO_COLOR` and whether the output is a terminal.

### vigild, the background service

The extension works on its own, but it can only remember what it saw since you logged in, and only while the shell runs. **vigild** keeps watch in the background, so alerts cover hours and days and `vigil history` works. It runs as you (never root), from a systemd user service, and costs about 0.7% of one core and 50 MB (it is capped at 20% of a core and 384 MB). When it runs, the extension and the CLI use it instead of sampling themselves.

History is **this session only** by default (in memory, up to 48 hours). In Settings → History you can save it to disk instead: one small file per hour in `~/.local/state/vigil/history`, readable only by you, deleted after the retention period (7 days by default). Settings shows how much space it takes.

### Install

```bash
git clone https://github.com/kigathi-chege/vigil.git
cd vigil
./install.sh --all      # the extension, the vigil command, and vigild
```

- `./install.sh` alone installs just the extension; `--cli` adds the command (and bash/zsh completion), `--daemon` adds vigild.
- `./install.sh --link` symlinks the extension instead of copying it, for working on it.
- `./install.sh --remove` removes everything; `--remove --purge` also deletes saved history.
- GNOME on Wayland loads new extensions at login: log out and back in once after installing or updating.

Needs GNOME Shell 46–50 (Ubuntu 24.04 and newer) and `gjs`, which ships with GNOME. Docker or Podman are optional: with access to their socket, containers get their names and Compose projects; without it, they show by ID.

### What Vigil reads, and what it sends

- It reads `/proc` and `/sys/fs/cgroup` (the same numbers `top` and `systemd-cgtop` use), app names and icons from `.desktop` files, and, if it can reach it, the Docker or Podman API for container names.
- It **never** reads environment variables or your files.
- Command lines are shown in the menu. Before anything is saved, copied into an AI request, or sent anywhere, passwords, tokens, API keys and keys in URLs are masked.
- Network: the verse of the day (a few times a day, from OurManna; Settings → Verse can switch to the bundled verses only), and nothing else unless you use Labs.

### Labs: AI explanations (off and hidden by default)

Settings → Advanced → *Show Labs* reveals a Labs page. There you can turn on **Explain what’s happening**, which adds a menu item and `vigil explain`. It works with any OpenAI-compatible endpoint: a local Ollama, OpenAI, OpenRouter, Anthropic through a compatible gateway, or your own gateway. The API key is kept in your GNOME keyring.

Nothing is sent until you press *Explain*, and you see exactly what would be sent first: a masked snapshot, the current alerts and, with vigild, half an hour of history. Nothing is sent in the background, and alerts never trigger it.

### Tests

```bash
gnome/tests/run-all.sh          # every unit and scenario test, about a minute
gnome/tests/run-all.sh --slow   # plus headless GNOME Shell runs (with and without vigild) and saved history
```

- Grouping and naming against fake `/proc` and `/sys/fs/cgroup` trees for every kind of group, including machines without cgroup v2.
- Alert rules replayed against recorded-style histories: a worker looping for an hour, a slow leak, a compile spike that must stay quiet, a runaway process.
- The container client against a fake Docker API socket; AI requests against a fake endpoint (the request sent must equal the preview, byte for byte); secret masking; group actions on a real throwaway scope.
- `gnome/tests/headless.sh` runs the extension in a throwaway headless GNOME Shell with its own D-Bus session and settings, opens the menu, drills down, raises an alert, disables and re-enables it, and saves screenshots. Your real session is never touched.

### How it is built

`gnome/vigil@kigathi-chege.github.io/core/` is plain GJS with no GNOME Shell imports. The extension, `cli/vigil.js` and `daemon/vigild.js` all use it, and vigild speaks D-Bus (`io.github.kigathi_chege.Vigil`), sending JSON snapshots. The design and the decisions behind it are in [docs/PLAN.md](docs/PLAN.md).

## Conky edition (X11)

A modular, reusable Conky widget framework with Cairo graphics rendering.

## Project Structure

```
conky/
├── conky.conf          # Main Conky configuration
├── lua/
│   ├── core.lua        # Shared drawing functions and theme
│   ├── layout.lua      # Widget positioning and management
│   └── widgets/
│       ├── bible.lua   # Bible verse widget
│       └── system.lua  # System information widget
└── cache/
    └── verse.json      # Bible verse cache (auto-created)
```

## Installation

**Quick Install:**
```bash
# Clone the repository
git clone https://github.com/kigathi-chege/vigil.git
cd vigil

# Copy to Conky config directory and start
cp -r . ~/.config/conky && conky -c ~/.config/conky/conky.conf
```

**Manual Install:**
```bash
# Clone the repository
git clone https://github.com/kigathi-chege/vigil.git

# Run from any location
conky -c /path/to/vigil/conky.conf
```

The framework uses relative paths - no configuration needed regardless of installation location.

## Architecture

### Core Framework (`core.lua`)
- **Theme System**: Centralized color, font, and spacing configuration
- **Drawing Helpers**: Rounded rectangles, card backgrounds, text wrapping
- **Text Rendering**: Multi-line text, right-aligned text, font management
- **Cache Utilities**: JSON file reading/writing helpers

### Layout Manager (`layout.lua`)
- **Widget Registry**: Priority-based widget ordering
- **Column Layout**: Automatic column wrapping when height exceeded
- **Dynamic Sizing**: Widgets can calculate their own height requirements
- **Spacing Management**: Consistent padding between widgets

### Widget System
Each widget follows the signature: `widget_function(cr, x, y, width, height)`

**Bible Widget** (`widgets/bible.lua`):
- Smart API fetching (startup + random daily updates)
- Local caching with graceful fallbacks
- Automatic text wrapping for long verses
- Right-aligned reference text

**System Widget** (`widgets/system.lua`):
- Real-time system information display
- Conky variable integration
- Consistent card-based design

## Adding New Widgets

1. **Create widget file** in `lua/widgets/yourwidget.lua`:
```lua
function your_widget(cr, x, y, width, height)
    -- Draw card background
    draw_card_background(cr, x, y, width, height)
    
    -- Your widget content here
    -- Use theme.* for consistent styling
    
    return height  -- or calculated height
end
```

2. **Register widget** in `layout.lua`:
```lua
local widgets = {
    {priority = 1, width = 400, height = 180, draw = system_widget},
    {priority = 2, width = 400, height = 200, draw = bible_widget},
    {priority = 3, width = 400, height = 150, draw = your_widget}  -- Add here
}
```

3. **Require widget** in `layout.lua`:
```lua
require("widgets.yourwidget")
```

## Customization

### Theme Configuration
Edit the `theme` table in `core.lua`:
```lua
theme = {
    card_bg_color = {0, 0, 0, 0.8},        -- RGBA background
    card_border_color = {1, 1, 1, 0.2},    -- RGBA border
    text_color = {1, 1, 1, 0.9},           -- Primary text
    text_secondary_color = {0.8, 0.8, 0.8, 0.8}, -- Secondary text
    font_verse = "DejaVu Sans",             -- Font families
    font_size_verse = 14,                   -- Font sizes
    card_corner_radius = 12,                -- Corner radius
    card_padding = 20,                      -- Internal padding
    widget_spacing = 15                     -- Space between widgets
}
```

### Layout Configuration
Edit the `layout` table in `layout.lua`:
```lua
local layout = {
    start_x = 0,                    -- Starting X position
    start_y = 0,                    -- Starting Y position
    max_column_height = 800,        -- Max height before new column
    column_width = 420              -- Width of each column
}
```

## Portability

The framework is fully portable:
- **No hardcoded paths** - uses relative paths from config file location
- **Auto-detects project root** - works regardless of installation directory
- **Self-contained** - all dependencies included in project structure
- **Cross-machine compatible** - copy entire directory and run anywhere

## Features Preserved

- **Visual Design**: Rounded cards, translucent backgrounds, soft borders
- **Smart API Management**: Bible verse caching and intelligent fetching
- **Text Wrapping**: Automatic line breaking for long content
- **Performance**: Efficient Cairo rendering with minimal API calls

## Requirements

- Conky with Cairo support
- Lua 5.1+
- curl (for Bible verse fetching)
- X11 desktop environment
