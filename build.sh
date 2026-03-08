#!/bin/bash
set -e

APP_NAME="epubreader"
BUILD_DIR="_build"
PREFIX="$PWD/run"

echo "=== Building $APP_NAME ==="

# Clean previous build if --clean is passed
if [[ "$1" == "--clean" ]]; then
    echo "Cleaning previous build..."
    rm -rf "$BUILD_DIR" "$PREFIX"
fi

# Setup meson build directory
if [[ ! -d "$BUILD_DIR" ]]; then
    echo "Setting up meson build directory..."
    meson setup "$BUILD_DIR" --prefix="$PREFIX"
else
    echo "Build directory exists, reconfiguring..."
    meson setup --reconfigure "$BUILD_DIR" --prefix="$PREFIX"
fi

# Compile
echo "Compiling..."
meson compile -C "$BUILD_DIR"

# Install to local prefix
echo "Installing to $PREFIX..."
meson install -C "$BUILD_DIR"

# Compile GSettings schemas
echo "Compiling GSettings schemas..."
glib-compile-schemas "$PREFIX/share/glib-2.0/schemas/"

echo ""
echo "=== Build complete ==="
echo "Run with:"
echo "  GSETTINGS_SCHEMA_DIR=$PREFIX/share/glib-2.0/schemas $PREFIX/bin/$APP_NAME"
