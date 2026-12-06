#!/usr/bin/env bash
source "$(dirname "$0")/env.sh"
solana cluster-version -u devnet
solana feature status -u devnet 2>/dev/null | grep -iE "sbpf|sbf|loader|elf|deploy" | head -30
