#!/bin/bash
# Builds SpotifyWidget.app and installs it into ~/Applications.
set -euo pipefail
cd "$(dirname "$0")"

# Web interface (ASCII art + animals)
(
  cd web
  [ -d node_modules ] || npm install --no-audit --no-fund
  npm run --silent build
)

swift build -c release
BIN="$(swift build -c release --show-bin-path)/SpotifyWidget"

APP="build/SpotifyWidget.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/SpotifyWidget"
cp Resources/Info.plist "$APP/Contents/Info.plist"
mkdir -p "$APP/Contents/Resources/web"
cp web/index.html web/style.css web/dist/app.js "$APP/Contents/Resources/web/"
cp web/vendor/ascii-animals/LICENSE "$APP/Contents/Resources/web/ascii-animals-LICENSE"
# Sign with a stable local certificate so macOS keeps the app's Accessibility
# and Automation permissions across rebuilds (an ad-hoc signature changes every
# build, which makes macOS forget them). The certificate is created once, in its
# own keychain; the password only guards this throwaway local key.
SIGN_DIR="$HOME/Library/Application Support/SpotifyWidget"
SIGN_KC="$SIGN_DIR/signing.keychain-db"
SIGN_PW="spotify-widget-local"
SIGN_NAME="SpotifyWidget Local Signing"
if [ ! -f "$SIGN_KC" ]; then
  echo "Creating local signing certificate..."
  mkdir -p "$SIGN_DIR"
  TMP="$(mktemp -d)"
  cat > "$TMP/cert.cnf" <<EOF
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=$SIGN_NAME
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$TMP/cert.cnf" \
    -keyout "$TMP/key.pem" -out "$TMP/cert.pem" 2>/dev/null
  /usr/bin/openssl pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" \
    -out "$TMP/id.p12" -passout "pass:$SIGN_PW" -name "$SIGN_NAME"
  security create-keychain -p "$SIGN_PW" "$SIGN_KC"
  security set-keychain-settings "$SIGN_KC" # no auto-lock
  security unlock-keychain -p "$SIGN_PW" "$SIGN_KC"
  security import "$TMP/id.p12" -k "$SIGN_KC" -P "$SIGN_PW" -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$SIGN_PW" "$SIGN_KC" >/dev/null
  rm -rf "$TMP"
fi
security unlock-keychain -p "$SIGN_PW" "$SIGN_KC"
SIGN_ID="$(security find-identity -p codesigning "$SIGN_KC" | awk -v n="\"$SIGN_NAME\"" 'index($0, n) {print $2; exit}')"
# codesign only finds identities in keychains on the search list, so add ours
# just for the signing step, then put the list back.
ORIG_KCS=()
while IFS= read -r kc; do ORIG_KCS+=("$(echo "$kc" | sed -e 's/^ *"//' -e 's/"$//')"); done < <(security list-keychains -d user)
security list-keychains -d user -s "${ORIG_KCS[@]}" "$SIGN_KC"
if ! codesign --force --sign "$SIGN_ID" "$APP"; then
  echo "Local certificate signing failed; falling back to ad-hoc signing."
  codesign --force --sign - "$APP"
fi
security list-keychains -d user -s "${ORIG_KCS[@]}"

DEST="$HOME/Applications/SpotifyWidget.app"
mkdir -p "$HOME/Applications"
pkill -x SpotifyWidget 2>/dev/null || true
rm -rf "$DEST"
cp -R "$APP" "$DEST"

echo
echo "Installed: $DEST"
echo "Launch with: open \"$DEST\""
