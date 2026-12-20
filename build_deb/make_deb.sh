#!/bin/bash
set -e

# Get package information
PACKAGE_JSON="../package.json"
PKG_NAME=$(jq -r .name $PACKAGE_JSON)
PKG_VERSION=$(jq -r .version $PACKAGE_JSON)
# Target architecture of the packaged SEA binary. Must match the arch the binary
# was cross-built for (see scripts/build-sea.mjs); dpkg refuses a mismatch.
PKG_ARCH="${PKG_ARCH:-amd64}"
MAINTAINER=$(jq -r .author $PACKAGE_JSON)
DESC=$(jq -r .description $PACKAGE_JSON)

# Stage under an arch-specific name so two arch builds cannot race on one tree.
# The .deb name keeps the historical `nest-deb.deb` for amd64 (release-deb.yml
# uploads that exact path) and gains the arch for any other target, so building
# arm64 cannot silently overwrite the amd64 artifact.
BUILD_DIR="${BUILD_DIR:-./nest-deb-${PKG_ARCH}}"
# The host-arch binary keeps the historical un-suffixed name; cross-built ones
# are named per arch (see the default output derivation in scripts/build-sea.mjs).
if [ "$PKG_ARCH" = "amd64" ]; then
  BUILD_DEB="${BUILD_DEB:-nest-deb.deb}"
  BIN_SOURCE="${BIN_SOURCE:-../standalone/nest}"
else
  BUILD_DEB="${BUILD_DEB:-nest-deb-${PKG_ARCH}.deb}"
  BIN_SOURCE="${BIN_SOURCE:-../standalone/nest-${PKG_ARCH}}"
fi

if [ ! -f "$BIN_SOURCE" ]; then
  echo "Nest binary not found at $BIN_SOURCE. Build it first!"
  exit 1
fi

# Guard against shipping a binary whose machine does not match the declared
# Architecture, which dpkg would reject on the target (or accept and then fail
# to exec). file(1) reports e.g. "x86-64", "ARM aarch64" or "ARM, EABI5".
# -L: BIN_SOURCE may be a symlink, and plain `file -b` would report the link
# itself and trip the mismatch branch.
if ! command -v file >/dev/null 2>&1; then
  echo "Error: file(1) is required to verify the binary architecture." >&2
  exit 1
fi
ELF_DESC=$(file -bL "$BIN_SOURCE")
case "$PKG_ARCH:$ELF_DESC" in
  amd64:*x86-64*|arm64:*aarch64*|armhf:*ARM,\ EABI5*) ;;
  *)
    echo "Architecture mismatch: PKG_ARCH=$PKG_ARCH but binary is: $ELF_DESC" >&2
    echo "Build it with: node scripts/build-sea.mjs --arch=<node-arch>" >&2
    exit 1
    ;;
esac

# Cleanup
rm -rf "$BUILD_DIR"
rm -rf "$BUILD_DEB"
mkdir -p "$BUILD_DIR/DEBIAN"
mkdir -p "$BUILD_DIR/usr/bin"
mkdir -p "$BUILD_DIR/lib/systemd/system"
mkdir -p "$BUILD_DIR/etc/nest"

# Copy files
cp "$BIN_SOURCE" "$BUILD_DIR/usr/bin/nest"
cp nest.service "$BUILD_DIR/lib/systemd/system/nest.service"
cp postinst "$BUILD_DIR/DEBIAN/postinst"
cp nest.conf "$BUILD_DIR/etc/nest/nest.conf"

# Set permissions
chmod 755 "$BUILD_DIR/DEBIAN/postinst"
chmod 755 "$BUILD_DIR/usr/bin/nest"
# Unit files in /usr/lib must be world-readable (0644) or systemd warns at
# boot ("marked world-inaccessible"). Secrets live in nest.conf (0600), not here.
chmod 644 "$BUILD_DIR/lib/systemd/system/nest.service"
chmod 600 "$BUILD_DIR/etc/nest/nest.conf"

# The SEA embeds Node, so it still links against the system C/C++ runtime.
# libatomic is easy to miss: minimal images do not always ship it, and the
# binary dies with "libatomic.so.1: cannot open shared object file".
# The version floors are the symbol requirements of the embedded Node
# (readelf -V usr/bin/nest: GLIBC_2.28, GLIBCXX_3.4.21). Without them dpkg
# would install onto an older release and the service would fail at
# start with "version `GLIBC_2.28' not found".
cat > "$BUILD_DIR/DEBIAN/control" <<EOF
Package: $PKG_NAME
Version: $PKG_VERSION
Section: base
Priority: optional
Installed-Size: $(du -s "$BUILD_DIR" | awk '{print $1}')
Architecture: $PKG_ARCH
Depends: libc6 (>= 2.28), libstdc++6 (>= 5.1), libgcc-s1, libatomic1
Maintainer: $MAINTAINER
Description: $DESC
EOF

# Mark config files as conffiles so dpkg preserves local changes on upgrade.
cat > "$BUILD_DIR/DEBIAN/conffiles" <<EOF
/etc/nest/nest.conf
EOF

# Sanity-check package metadata so config handling cannot silently regress.
if [ ! -f "$BUILD_DIR/etc/nest/nest.conf" ]; then
  echo "Error: missing packaged config at $BUILD_DIR/etc/nest/nest.conf"
  exit 1
fi

if ! grep -Fxq "/etc/nest/nest.conf" "$BUILD_DIR/DEBIAN/conffiles"; then
  echo "Error: /etc/nest/nest.conf is not declared in DEBIAN/conffiles"
  exit 1
fi

# Build package. Pass the output path explicitly: without it dpkg-deb always
# writes "${BUILD_DIR}.deb", which silently ignores a custom $BUILD_DEB.
dpkg-deb --build --root-owner-group "$BUILD_DIR" "$BUILD_DEB"

# realpath so an absolute $BUILD_DEB is not prefixed with the cwd.
echo "Package built: $(realpath "$BUILD_DEB")"

# Cleanup
rm -rf "$BUILD_DIR"