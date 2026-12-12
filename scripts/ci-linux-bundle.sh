#!/usr/bin/env bash
set -euo pipefail

# linuxdeploy starts dpkg-query once per library, including copies already in
# the AppDir. Index this runner's installed files once, only for this build.
cache=$(mktemp -d)
trap 'rm -rf "$cache"' EXIT
# A terminator distinguishes libfoo.so from libfoo.so.1 in fixed-string searches.
dpkg-query -S '/*' | grep -F -e ': /usr/lib/' -e ": $PWD/" | sed 's/$/|/' > "$cache/owners"
touch "$cache/queries" "$cache/replies"
cat > "$cache/dpkg-query" <<'QUERY'
#!/bin/bash
set -eu
# Only plain, absolute file ownership lookups. Pass through globs, alternate
# options and ambiguous results to the real tool.
if [[ $# == 2 && $1 == -S && $2 =~ ^/[a-zA-Z0-9_./+-]+$ &&
      ( $2 == /usr/lib/* || $2 == "$BUNDLE_ROOT/"* ) ]]; then
  status=0
  reply=$(LC_ALL=C grep -F -- ": $2|" "$OWNER_INDEX/owners") || status=$?
  if (( status <= 1 )) && [[ $reply != *$'\n'* ]]; then
    printf '%s\n' "$2" >> "$OWNER_INDEX/queries"
    if (( status == 1 )); then exit 1; fi
    printf '%s\n' "${reply%|}" >> "$OWNER_INDEX/replies"
    printf '%s\n' "${reply%|}"
    exit 0
  fi
fi
exec /usr/bin/dpkg-query "$@"
QUERY
chmod +x "$cache/dpkg-query"

# Tauri patches the executable in place for each format. Give DEB and RPM
# their own target directory while linuxdeploy builds the AppImage.
release=src-tauri/target/release
root=$release/bundle
mkdir -p "$cache/release"
cp "$release/Jukebox" "$cache/release/"
CARGO_TARGET_DIR="$cache" npm run tauri bundle -- --verbose --bundles deb,rpm \
  --config '{"bundle":{"linux":{"rpm":{"compression":{"type":"zstd","level":3}}}}}' &
packages=$!
status=0
OWNER_INDEX="$cache" BUNDLE_ROOT="$PWD" PATH="$cache:$PATH" \
  npm run tauri bundle -- --verbose --bundles appimage || status=$?
wait "$packages"
if (( status )); then exit "$status"; fi
mv "$cache/release/bundle"/{deb,rpm} "$root/"

# Replay every distinct file (including misses) in one native query. Exit 1
# means some files, e.g. our own AppDir copies, have no installed owner.
sort -u "$cache/queries" > "$cache/paths"
mapfile -t paths < "$cache/paths"
if (( ${#paths[@]} )); then
  dpkg-query -S "${paths[@]}" > "$cache/actual" 2> "$cache/errors" || {
    status=$?
    if (( status != 1 )); then cat "$cache/errors" >&2; exit "$status"; fi
  }
  sort -u "$cache/actual" > "$cache/expected"
  sort -u "$cache/replies" > "$cache/observed"
  diff -u "$cache/expected" "$cache/observed"
  echo "Verified $(wc -l < "$cache/queries") ownership queries over ${#paths[@]} distinct paths."
else
  echo "::warning::No package ownership lookups used the index. Check whether linuxdeploy still needs it."
fi

for pattern in 'deb/*.deb' 'rpm/*.rpm' 'appimage/*.AppImage'; do
  files=("$root"/$pattern)
  [[ ${#files[@]} == 1 && -s ${files[0]} ]] || { echo "Expected one nonempty $pattern" >&2; exit 1; }
done
