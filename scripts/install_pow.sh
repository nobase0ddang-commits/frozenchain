#!/usr/bin/env bash
source "$(dirname "$0")/env.sh"
cargo install devnet-pow 2>&1 | grep -E -A6 "^error" | head -40
which devnet-pow && devnet-pow --help | head -20
