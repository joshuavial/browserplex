#!/bin/sh
# Offline synthetic verification only. Creates/removes temporary fake-signing Git repos and
# fixture files via node:test. Syntax checks read the wrapper/test files. No network/AMO,
# browser/app launch, credentials, keychain, global links, dist build or macOS grants.
# Run from this worktree. No persistent output except the caller's optional test log.
set -eu
node --check scripts/sign-firefox.mjs
node --check scripts/sign-firefox.node-tests.mjs
node --test scripts/sign-firefox.node-tests.mjs
git diff --check
