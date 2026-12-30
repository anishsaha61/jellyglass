#!/usr/bin/env bash
# Build the Rust library for Android ABIs into app/src/main/jniLibs.
# Usage: ANDROID_NDK_HOME=... ./build-native.sh arm64-v8a [x86_64]
set -euo pipefail
cd "$(dirname "$0")"
API=26
BIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
for abi in "$@"; do
  case "$abi" in
    arm64-v8a) triple=aarch64-linux-android ;;
    x86_64) triple=x86_64-linux-android ;;
    *) echo "unknown ABI $abi" >&2; exit 1 ;;
  esac
  under=${triple//-/_}; upper=${under^^}
  export "CC_$under=$BIN/$triple$API-clang" "AR_$under=$BIN/llvm-ar"
  export "CARGO_TARGET_${upper}_LINKER=$BIN/$triple$API-clang"
  # 16 KB pages: required on new phones.
  export "CARGO_TARGET_${upper}_RUSTFLAGS=-C link-arg=-Wl,-z,max-page-size=16384"
  rustup target add "$triple"
  cargo build --locked --release -p jellyglass-android --target "$triple"
  mkdir -p "app/src/main/jniLibs/$abi"
  cp "target/$triple/release/libjellyglass_android.so" "app/src/main/jniLibs/$abi/"
done
