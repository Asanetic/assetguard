BASE=${BASE:-/var/www/html/baseapps}
OUT=$(mktemp -d)
cd "$BASE" || exit 1

# 1. Copy source files only (no .env, node_modules, builds, uploads)
find assetguard -type d \( -name node_modules -o -name .next -o -name .git -o -name uploads \) -prune -o \
  -type f \( -name '*.js' -o -name '*.jsx' -o -name '*.ts' -o -name '*.tsx' -o -name '*.mjs' -o -name '*.php' -o -name package.json \) \
  -size -1024k -exec cp --parents -t "$OUT" {} +

# 2. List every Maps-related line across ALL apps
grep -rnIE "GoogleMap|useLoadScript|google\.maps|Directions|maps\.googleapis|geolocation/v1|Geocoder|geocode" . \
  --include='*.js' --include='*.jsx' --include='*.ts' --include='*.tsx' --include='*.mjs' --include='*.php' \
  --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.git | cut -c1-300 > "$OUT/maps-hits.txt"

# 3. Mask Google API keys
find "$OUT" -type f -exec sed -i -E 's/AIza[0-9A-Za-z_-]{30,}/AIza_REDACTED/g' {} +

# 4. Zip it into your home folder
cd "$OUT" && python3 -m zipfile -c "$HOME/maps-audit.zip" assetguard maps-hits.txt

echo "--- Check these for hardcoded secrets before sharing ---"
grep -rniE "(password|passwd|secret|token|api_?key)[\"']?[[:space:]]*(=>|[:=])[[:space:]]*[\"'][^\"']{6,}" assetguard
echo "--- Done ---"
ls -lh "$HOME/maps-audit.zip"
rm -rf "$OUT"
