#!/bin/bash
# Builds LM for TestFlight. Run from anywhere:
#   LM_GOOGLE_IOS_CLIENT_ID=<iOS client ID> apps/ios/scripts/archive.sh            archive and a signed .ipa, nothing uploaded
#   LM_GOOGLE_IOS_CLIENT_ID=<iOS client ID> apps/ios/scripts/archive.sh --upload   the same, then upload to App Store Connect
# The build number is the UTC time, so every upload is higher than the one before.
# The build is marked for internal testing only: Apple won't offer it to external testers or the App Store.
set -euo pipefail
cd "$(dirname "$0")/.."

upload=no
case "${1:-}" in "") ;; --upload) upload=yes ;; *) echo "usage: $0 [--upload]" >&2; exit 2 ;; esac
[[ "${LM_GOOGLE_IOS_CLIENT_ID:-}" =~ ^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$ ]] || {
  echo "Set LM_GOOGLE_IOS_CLIENT_ID to the iOS OAuth client ID, so nobody has to paste it in the app." >&2; exit 2; }
if [[ $upload = yes && -n "$(git status --porcelain -- .)" ]]; then
  echo "apps/ios has uncommitted changes. Commit them before uploading." >&2; exit 2
fi

build=$(date -u +%Y%m%d%H%M)
out="build/testflight/$build"
mkdir -p "$out"
echo "LM build $build from $(git rev-parse --short HEAD)"

xcodebuild archive -quiet -project LM.xcodeproj -scheme LM -configuration Release -destination 'generic/platform=iOS' \
  -archivePath "$out/LM.xcarchive" -derivedDataPath build/DerivedData -allowProvisioningUpdates \
  CURRENT_PROJECT_VERSION="$build" LM_GOOGLE_IOS_CLIENT_ID="$LM_GOOGLE_IOS_CLIENT_ID"

options() {
  /usr/libexec/PlistBuddy -c "Add :method string app-store-connect" -c "Add :destination string $1" \
    -c "Add :signingStyle string automatic" -c "Add :testFlightInternalTestingOnly bool true" \
    -c "Add :manageAppVersionAndBuildNumber bool false" "$out/$1.plist" >/dev/null
}
options export
xcodebuild -exportArchive -archivePath "$out/LM.xcarchive" -exportOptionsPlist "$out/export.plist" -exportPath "$out/ipa" -allowProvisioningUpdates
echo "archive: apps/ios/$out/LM.xcarchive"
echo "ipa:     apps/ios/$out/ipa/LM.ipa"
if [[ $upload = yes ]]; then
  options upload
  xcodebuild -exportArchive -archivePath "$out/LM.xcarchive" -exportOptionsPlist "$out/upload.plist" -exportPath "$out/upload" -allowProvisioningUpdates
fi
