#!/usr/bin/env bash
# Build the Vigil release artifacts locally or in CI.
#
#   scripts/build-release.sh VERSION OUT_DIR [BASE_URL]
#
# Produces in OUT_DIR:
#   vigil-gnome-<version>.shell-extension.zip   GNOME Shell extension (metadata version-name set to VERSION)
#   vigil-conky-<version>.tar.gz                Conky/Lua edition (conky.conf + lua/ + cache/ at vigil/ root)
#   install.sh                                  the published installer (from release/install.sh)
#   SHA256SUMS, version.txt, latest.json        manifest for downloads.signol.org/vigil/
set -Eeuo pipefail

VERSION="${1:?usage: build-release.sh VERSION OUT_DIR [BASE_URL]}"
OUT="${2:?out dir required}"
BASE="${3:-https://downloads.signol.org/vigil}"
ROOT="$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/.." && pwd)"
UUID="vigil@kigathi-chege.github.io"
EXT="$ROOT/gnome/$UUID"

[[ "$VERSION" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]] || { echo "bad version '$VERSION'" >&2; exit 2; }
VERSION="${VERSION#v}"
[[ -d "$EXT" && -f "$ROOT/conky.conf" ]] || { echo "run from a vigil checkout" >&2; exit 1; }

mkdir -p "$OUT"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# --- GNOME extension zip -------------------------------------------------
# Copy the extension, stamp the release version into metadata.json and compile
# the settings schema, so the zip is what `gnome-extensions install` expects.
cp -r "$EXT" "$tmp/$UUID"
sed -i -E "s/\"version-name\"[[:space:]]*:[[:space:]]*\"[^\"]*\"/\"version-name\": \"$VERSION\"/" "$tmp/$UUID/metadata.json"
grep -q "\"version-name\": \"$VERSION\"" "$tmp/$UUID/metadata.json" || { echo "could not stamp version-name" >&2; exit 1; }
if command -v glib-compile-schemas >/dev/null; then
  rm -f "$tmp/$UUID/schemas/gschemas.compiled"
  glib-compile-schemas --strict "$tmp/$UUID/schemas"
else
  echo "warning: glib-compile-schemas not found; schema stays uncompiled" >&2
fi
GNOME_ZIP="$OUT/vigil-gnome-$VERSION.shell-extension.zip"
if command -v gnome-extensions >/dev/null; then
  (cd "$tmp" && gnome-extensions pack "$UUID" --force --out-dir "$OUT" \
    --extra-source=core --extra-source=verse.js --extra-source=desktop.js --extra-source=explain.js \
    --extra-source=verses.json \
    >/dev/null)
  built="$(find "$OUT" -maxdepth 1 -name '*.shell-extension.zip' | head -1)"
  [[ -n "$built" ]] && mv "$built" "$GNOME_ZIP"
else
  echo "warning: gnome-extensions not found; zipping manually" >&2
  (cd "$tmp" && zip -qr "$GNOME_ZIP" "$UUID")
fi
[[ -s "$GNOME_ZIP" ]] || { echo "GNOME zip was not built" >&2; exit 1; }

# --- Conky/Lua bundle ----------------------------------------------------
stage="$tmp/vigil"
mkdir -p "$stage"
cp "$ROOT/conky.conf" "$stage/"
cp -r "$ROOT/lua" "$stage/lua"
mkdir -p "$stage/cache"
cp "$ROOT/cache/verse.json" "$stage/cache/" 2>/dev/null || true
CONKY_TGZ="$OUT/vigil-conky-$VERSION.tar.gz"
tar -czf "$CONKY_TGZ" -C "$tmp" vigil

printf '%s\n' "$VERSION" > "$OUT/version.txt"
cp "$ROOT/release/install.sh" "$OUT/install.sh"

( cd "$OUT" && sha256sum -- vigil-gnome-*.zip vigil-conky-*.tar.gz install.sh version.txt > SHA256SUMS )

BASE="${BASE%/}"
cat > "$OUT/latest.json" <<EOF
{
  "version": "$VERSION",
  "files": [
    { "label": "GNOME Shell extension (zip)", "url": "$BASE/$VERSION/vigil-gnome-$VERSION.shell-extension.zip" },
    { "label": "Conky bundle (tar.gz)", "url": "$BASE/$VERSION/vigil-conky-$VERSION.tar.gz" },
    { "label": "Installer", "url": "$BASE/install.sh" },
    { "label": "SHA256SUMS", "url": "$BASE/$VERSION/SHA256SUMS" }
  ]
}
EOF

echo "Built vigil $VERSION in $OUT"
ls -la "$OUT"
