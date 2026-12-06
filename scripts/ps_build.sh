#!/usr/bin/env bash
ps -eo pid,etime,cmd | grep -E "cargo|rustc|build-sbf|platform-tools|curl" | grep -v grep | cut -c1-160 | head -8
ls ~/.cache/solana/
