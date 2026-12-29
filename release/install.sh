#!/bin/sh
# Vigil installer — the file published at https://downloads.signol.org/vigil/install.sh
#
#   curl -fsSL https://downloads.signol.org/vigil/install.sh | sh
#
# Detects the desktop and installs the matching edition:
#   - GNOME Shell (Ubuntu and other GNOME desktops, incl. Wayland): the extension zip
#   - anything else with Conky: the Conky/Lua bundle into ~/.config/conky/vigil
#   - otherwise: prints manual instructions for both.
#
# Env:
#   VIGIL_VERSION        pin a version instead of latest
#   VIGIL_DOWNLOADS_BASE manifest base (default https://downloads.signol.org/vigil)
set -eu

BASE="${VIGIL_DOWNLOADS_BASE:-https://downloads.signol.org/vigil}"
VERSION="${VIGIL_VERSION:-}"
UUID="vigil@kigathi-chege.github.io"

die() { echo "vigil install: $*" >&2; exit 1; }
note() { echo "==> $*"; }

for tool in curl tar; do command -v "$tool" >/dev/null || die "$tool is required"; done

if [ -z "$VERSION" ]; then
  VERSION="$(curl -fsSL "$BASE/latest.json" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  [ -n "$VERSION" ] || die "cannot read $BASE/latest.json"
fi
case "$VERSION" in ''|*[!0-9A-Za-z._-]*) die "bad version '$VERSION'" ;; esac
note "vigil $VERSION"

fetch() { # url dest
  curl -fsSL "$1" -o "$2" || die "download failed: $1"
}

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

is_gnome() {
  command -v gnome-shell >/dev/null 2>&1 \
    && command -v gnome-extensions >/dev/null 2>&1 \
    && { [ "${XDG_CURRENT_DESKTOP:-}" = "GNOME" ] || [ "${DESKTOP_SESSION:-}" = "gnome" ] || [ -n "${GNOME_SHELL_SESSION_MODE:-}" ]; }
}

if is_gnome; then
  note "GNOME detected — installing the shell extension"
  zip="$tmp/vigil-gnome-$VERSION.shell-extension.zip"
  fetch "$BASE/$VERSION/vigil-gnome-$VERSION.shell-extension.zip" "$zip"
  gnome-extensions install --force "$zip" || die "gnome-extensions install failed"
  gnome-extensions enable "$UUID" 2>/dev/null || {
    current="$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || echo '@as []')"
    case "$current" in
      *"'$UUID'"*) ;;
      "@as []"|"[]") gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
      *) gsettings set org.gnome.shell enabled-extensions "${current%]}, '$UUID']" ;;
    esac
  }
  echo "Installed and enabled. GNOME loads extensions at login: log out and back in once to see it."
elif command -v conky >/dev/null 2>&1; then
  note "Conky detected — installing the Conky/Lua edition"
  tgz="$tmp/vigil-conky-$VERSION.tar.gz"
  fetch "$BASE/$VERSION/vigil-conky-$VERSION.tar.gz" "$tgz"
  dest="${XDG_CONFIG_HOME:-$HOME/.config}/conky"
  mkdir -p "$dest"
  tar -xzf "$tgz" -C "$dest" || die "tarball is corrupt"
  echo "Extracted to $dest/vigil"
  echo "Run it with:  conky -c $dest/vigil/conky.conf"
  echo "(add that line to your desktop autostart to keep it running)"
else
  cat >&2 <<EOF
vigil install: no supported desktop detected.

GNOME (Ubuntu and other GNOME desktops):
  1. Download $BASE/$VERSION/vigil-gnome-$VERSION.shell-extension.zip
  2. gnome-extensions install --force vigil-gnome-$VERSION.shell-extension.zip
  3. Log out and back in once (Wayland loads extensions at login).

Conky (X11 desktops):
  1. Download $BASE/$VERSION/vigil-conky-$VERSION.tar.gz
  2. tar -xzf vigil-conky-$VERSION.tar.gz -C ~/.config/conky
  3. conky -c ~/.config/conky/vigil/conky.conf
EOF
fi
