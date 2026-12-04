#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"
mkdir -p .gradle/vendor
artifact=.gradle/vendor/glyph-matrix-sdk-2.0.aar
checksum=329393019db5f0f987c6245855d13fa273d06756c68829ca0f6ae686ba336da1
revision=8ee807a9312a640b0d43051450924e3446bc1d78
url="https://raw.githubusercontent.com/Nothing-Developer-Programme/Glyph-Developer-Kit/$revision/sdk/glyph-matrix-sdk-2.0.aar"

verify() {
    printf '%s  %s\n' "$checksum" "$1" | sha256sum --check --status
}

if [[ -f "$artifact" ]] && verify "$artifact" >/dev/null 2>&1; then
    exit 0
fi
temporary=$(mktemp "$artifact.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
curl --fail --silent --show-error --location "$url" --output "$temporary"
verify "$temporary"
mv -f -- "$temporary" "$artifact"
