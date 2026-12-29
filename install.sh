#!/usr/bin/env bash
# Install Vigil for the current user. Nothing needs root, and nothing beyond what GNOME ships (GJS).
#   ./install.sh                  the GNOME Shell extension (same as --extension)
#   ./install.sh --cli            the `vigil` command in ~/.local/bin, with bash/zsh completion
#   ./install.sh --daemon         the CLI, plus vigild started with your session (systemd user service)
#   ./install.sh --all            all three
#   ./install.sh --link ...       symlink the extension instead of copying (for working on it)
#   ./install.sh --remove         remove everything installed (keeps saved history and settings)
#   ./install.sh --remove --purge also delete saved history and the verse cache
set -Eeuo pipefail

ROOT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
UUID=vigil@kigathi-chege.github.io
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
SHARE="$DATA/vigil"
BIN="$HOME/.local/bin"

want_ext='' want_cli='' want_daemon='' link='' remove='' purge=''
[[ $# -eq 0 ]] && want_ext=1
for arg in "$@"; do
  case "$arg" in
    --extension) want_ext=1 ;;
    --cli) want_cli=1 ;;
    --daemon) want_cli=1; want_daemon=1 ;;
    --all) want_ext=1; want_cli=1; want_daemon=1 ;;
    --link) link=1; want_ext=1 ;;
    --remove) remove=1 ;;
    --purge) purge=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg"; sed -n '2,10p' "$0"; exit 1 ;;
  esac
done

command -v gjs >/dev/null || { echo "Vigil needs gjs (it ships with GNOME: sudo apt install gjs)."; exit 1; }

if [[ -n "$remove" ]]; then
  unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/vigild.service"
  if [[ -f "$unit" ]] && command -v systemctl >/dev/null; then
    systemctl --user disable --now vigild.service 2>/dev/null || true
    rm -f "$unit"
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  rm -rf "$SHARE"
  [[ -L "$BIN/vigil" || -f "$BIN/vigil" ]] && rm -f "$BIN/vigil"
  rm -f "$DATA/bash-completion/completions/vigil" "$DATA/zsh/site-functions/_vigil"
  "$ROOT/gnome/install.sh" --remove
  if [[ -n "$purge" ]]; then
    rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/vigil" "${XDG_CACHE_HOME:-$HOME/.cache}/vigil"
    echo "Saved history and the verse cache are deleted too."
  else
    echo "Saved history (if any) is kept in ${XDG_STATE_HOME:-$HOME/.local/state}/vigil: --remove --purge deletes it."
  fi
  echo "Settings stay in dconf: dconf reset -f /org/gnome/shell/extensions/vigil/ clears them."
  exit 0
fi

if [[ -n "$want_ext" ]]; then
  if [[ -n "$link" ]]; then "$ROOT/gnome/install.sh" --link; else "$ROOT/gnome/install.sh"; fi
fi

if [[ -n "$want_cli" ]]; then
  # The CLI and vigild import core/ from the extension folder's layout, so the copy keeps it.
  rm -rf "$SHARE"
  mkdir -p "$SHARE/gnome/$UUID" "$BIN"
  cp -r "$ROOT/bin" "$ROOT/cli" "$ROOT/daemon" "$SHARE/"
  cp -r "$ROOT/gnome/$UUID/core" "$ROOT/gnome/$UUID/schemas" "$SHARE/gnome/$UUID/"
  rm -f "$SHARE/gnome/$UUID/schemas/gschemas.compiled"
  glib-compile-schemas --strict "$SHARE/gnome/$UUID/schemas"
  ln -sf "$SHARE/bin/vigil" "$BIN/vigil"
  mkdir -p "$DATA/bash-completion/completions" "$DATA/zsh/site-functions"
  cp "$ROOT/completions/vigil.bash" "$DATA/bash-completion/completions/vigil"
  cp "$ROOT/completions/_vigil" "$DATA/zsh/site-functions/_vigil"
  echo "Installed the vigil command: $BIN/vigil (try: vigil why)."
  case ":$PATH:" in *":$BIN:"*) ;; *) echo "Note: $BIN isn't on your PATH yet; add it, or open a new terminal." ;; esac
fi

if [[ -n "$want_daemon" ]]; then
  if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
    "$SHARE/bin/vigil" install-service
  else
    echo "No systemd user session here, so vigild can't be started automatically."
    echo "Run it yourself with: gjs -m $SHARE/daemon/vigild.js"
  fi
fi
