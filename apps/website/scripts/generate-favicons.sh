#!/bin/sh
# Renders the website icon set from the SVG sources in packages/brand/public.
# SVG is the source of truth: outputs are generated, never hand-edited.
# Needs ImageMagick (magick or convert); uses rsvg-convert for rasterising when present.
# Renders into a temp dir first: on any failure committed assets stay untouched.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
SRC="$HERE/../../../packages/brand/public"
OUT="$HERE/../public"
BG="#FAFAFC"

if command -v magick >/dev/null 2>&1; then IM="magick"
elif command -v convert >/dev/null 2>&1; then IM="convert"
else
  echo "generate-favicons: ImageMagick (magick or convert) not found; install it (e.g. brew install imagemagick). Committed assets left untouched." >&2
  exit 1
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# svg2png <svg> <width> <height> <out> [background]
svg2png() {
  _bg=${5:-none}
  if command -v rsvg-convert >/dev/null 2>&1; then
    rsvg-convert -w "$2" -h "$3" -b "$_bg" "$1" -o "$4"
  else
    $IM -background "$_bg" -density 1200 "$1" -resize "$2x$3!" "$4"
  fi
}

STRIP="-strip -define png:exclude-chunk=date,time,tEXt,zTXt"

for s in 16 32 48; do svg2png "$SRC/favicon.svg" $s $s "$TMP/f$s.png"; done
$IM "$TMP/f16.png" "$TMP/f32.png" "$TMP/f48.png" -strip "$TMP/favicon.ico"

for s in 180 192 512; do
  svg2png "$SRC/favicon.svg" $s $s "$TMP/i$s.png" "$BG"
  $IM "$TMP/i$s.png" $STRIP "$TMP/i$s.png"
done
mv "$TMP/i180.png" "$TMP/apple-touch-icon.png"
mv "$TMP/i192.png" "$TMP/icon-192.png"
mv "$TMP/i512.png" "$TMP/icon-512.png"

svg2png "$SRC/og-template.svg" 1200 630 "$TMP/social-preview.png" "$BG"
$IM "$TMP/social-preview.png" $STRIP "$TMP/social-preview.png"

cat > "$TMP/site.webmanifest" <<'JSON'
{
  "name": "LearnnTag",
  "short_name": "LearnnTag",
  "icons": [
    { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png" }
  ],
  "theme_color": "#6D28D9",
  "background_color": "#FAFAFC",
  "display": "standalone"
}
JSON

mkdir -p "$OUT"
cp "$SRC/favicon.svg" "$OUT/favicon.svg"
for f in favicon.ico apple-touch-icon.png icon-192.png icon-512.png social-preview.png site.webmanifest; do
  cp "$TMP/$f" "$OUT/$f"
done
echo "generate-favicons: wrote $(ls "$OUT" | wc -l | tr -d ' ') files to $OUT"
