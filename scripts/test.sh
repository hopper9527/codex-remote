#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
node --test desktop-bridge/*.test.cjs
node --test harmony-app/tests/*.test.mjs
node --test linux-deployment/lan-address.test.cjs
node linux-deployment/verify-static-proxy.cjs
node linux-deployment/verify-lan-https-proxy.cjs
node linux-deployment/verify-renew-lan-certificate.cjs
python3 -B -m unittest discover -s linux-deployment/tests
