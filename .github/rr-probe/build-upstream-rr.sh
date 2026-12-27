#!/usr/bin/env bash
# The caller bounds the entire build, including installation and cloning.
set -euo pipefail
base=$1
sudo apt-get install -y -qq capnproto libcapnp-dev zlib1g-dev libzstd-dev cmake \
  ninja-build g++ pkg-config python3-pexpect
git clone --depth 1 https://github.com/rr-debugger/rr "$base/src"
git -C "$base/src" rev-parse HEAD | tee "$base/commit"
cmake -S "$base/src" -B "$base/build" -G Ninja -Ddisable32bit=ON -DBUILD_TESTS=OFF \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_FLAGS_RELEASE='-O1 -DNDEBUG'
cmake --build "$base/build" --parallel "$(nproc)"
