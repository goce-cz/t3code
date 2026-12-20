#!/bin/sh
# Builds the fork's Mac DMG signed with the local self-signed certificate.
# Usage: scripts/build-fork-mac-dmg.sh <version>
# The certificate lives in its own keychain under ~/.t3code-signing; it joins the keychain
# search list only while the build runs, because codesign finds an untrusted identity no other way.
set -eu
VERSION="$1"
SIGNING_DIR="${T3CODE_FORK_SIGNING_DIR:-$HOME/.t3code-signing}"
KEYCHAIN="$SIGNING_DIR/signing.keychain-db"
IDENTITY=$(openssl x509 -in "$SIGNING_DIR/cert.pem" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d :)

security unlock-keychain -p "$(cat "$SIGNING_DIR/keychain-password")" "$KEYCHAIN"
ORIGINAL=$(security list-keychains -d user | sed 's/^ *"//;s/"$//')
restore() {
  printf '%s\n' "$ORIGINAL" | tr '\n' '\0' | xargs -0 security list-keychains -d user -s
}
trap restore EXIT
printf '%s\n%s\n' "$ORIGINAL" "$KEYCHAIN" | tr '\n' '\0' | xargs -0 security list-keychains -d user -s

env -u GITHUB_REPOSITORY -u T3CODE_DESKTOP_UPDATE_REPOSITORY \
  T3CODE_MAC_LOCAL_SIGN_IDENTITY="$IDENTITY" \
  node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch arm64 --build-version "$VERSION"
