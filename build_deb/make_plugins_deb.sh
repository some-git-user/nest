#!/bin/bash
set -e

# Get package information
PACKAGE_JSON="../package.json"
PKG_VERSION=$(jq -r .version $PACKAGE_JSON)
PKG_NAME="nest-plugins"
PKG_ARCH="all"
MAINTAINER=$(jq -r .author $PACKAGE_JSON)
DESC="Plugin collection for the nest monitoring application"

BUILD_DIR="./nest-plugins-deb"
PLUGINS_SRC="../plugins"
BUILD_DEB="nest-plugins-deb.deb"

# Plugin files to package (source .ts files)
PLUGIN_FILES=()
for f in "$PLUGINS_SRC"/*.ts; do
    if [[ "$f" != *.test.ts ]]; then
        PLUGIN_FILES+=("$(basename "$f")")
    fi
done

# Sidecar manifests to package (per-plugin trust: <name>.manifest.json next to
# <name>.ts). Every plugin must ship one or the loader refuses it (fail-secure).
MANIFEST_FILES=()
for m in "$PLUGINS_SRC"/*.manifest.json; do
    MANIFEST_FILES+=("$(basename "$m")")
done

# Config files to package
CONFIG_FILES=(
    local-presets.conf.example
    logcheck.conf.example
)

# Validate sources
for f in "${PLUGIN_FILES[@]}"; do
    if [ ! -f "$PLUGINS_SRC/$f" ]; then
        echo "Plugin source not found: $PLUGINS_SRC/$f" >&2
        exit 1
    fi
done

# Every plugin source must have a matching sidecar manifest.
for f in "${PLUGIN_FILES[@]}"; do
    manifest="${f%.ts}.manifest.json"
    if [ ! -f "$PLUGINS_SRC/$manifest" ]; then
        echo "Missing sidecar manifest for plugin: $PLUGINS_SRC/$manifest" >&2
        exit 1
    fi
done

# Validate config sources
for f in "${CONFIG_FILES[@]}"; do
    if [ ! -f "$PLUGINS_SRC/configs/$f" ]; then
        echo "Config source not found: $PLUGINS_SRC/configs/$f" >&2
        exit 1
    fi
done

# Cleanup
rm -rf "$BUILD_DIR"
rm -rf "$BUILD_DEB"
mkdir -p "$BUILD_DIR/DEBIAN"
mkdir -p "$BUILD_DIR/usr/share/nest-plugins/configs"

# Stage plugin files
for f in "${PLUGIN_FILES[@]}"; do
    cp "$PLUGINS_SRC/$f" "$BUILD_DIR/usr/share/nest-plugins/$f"
done

# Stage sidecar manifests
for m in "${MANIFEST_FILES[@]}"; do
    cp "$PLUGINS_SRC/$m" "$BUILD_DIR/usr/share/nest-plugins/$m"
done

# Stage config files
for f in "${CONFIG_FILES[@]}"; do
    cp "$PLUGINS_SRC/configs/$f" "$BUILD_DIR/usr/share/nest-plugins/configs/$f"
done

# Copy maintainer scripts
cp plugins-postinst "$BUILD_DIR/DEBIAN/postinst"
cp plugins-postrm   "$BUILD_DIR/DEBIAN/postrm"

# Set permissions
chmod 755 "$BUILD_DIR/DEBIAN/postinst"
chmod 755 "$BUILD_DIR/DEBIAN/postrm"
chmod 644 "$BUILD_DIR/usr/share/nest-plugins/"*.ts 2>/dev/null || true
chmod 644 "$BUILD_DIR/usr/share/nest-plugins/"*.manifest.json 2>/dev/null || true
find "$BUILD_DIR/usr/share/nest-plugins" -mindepth 2 -type f -exec chmod 644 {} +
chmod 644 "$BUILD_DIR/usr/share/nest-plugins/configs/"*

# Create control file
# Depends on the main nest package to ensure /etc/nest/nest.conf is present.
cat > "$BUILD_DIR/DEBIAN/control" <<EOF
Package: $PKG_NAME
Version: $PKG_VERSION
Section: base
Priority: optional
Installed-Size: $(du -s "$BUILD_DIR" | awk '{print $1}')
Architecture: $PKG_ARCH
Depends: nest (= $PKG_VERSION)
Maintainer: $MAINTAINER
Description: $DESC
EOF

# Build package. Pass the output path explicitly: without it dpkg-deb always
# writes "${BUILD_DIR}.deb", ignoring a custom $BUILD_DEB.
dpkg-deb --build --root-owner-group "$BUILD_DIR" "$BUILD_DEB"

echo "Package built: $(pwd)/$BUILD_DEB"

# Cleanup
rm -rf "$BUILD_DIR"
