#!/usr/bin/env bash
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
anchor build 2>&1 | grep -E 'error|Finished' | head -10
ls -la target/deploy/cold_rwa.so | awk '{print "program bytes", $5}'
