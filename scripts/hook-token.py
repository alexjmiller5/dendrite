#!/usr/bin/env python3
"""Mint the token one source uses to post hook events.

    scripts/hook-token.py SOURCE            mint, print the token once
    scripts/hook-token.py SOURCE --revoke   revoke every token of that source

The service stores only the token's hash. Needs operator access to the
project's D1 database through wrangler. Pipe the output straight into the
source's secret store.
"""

import hashlib
import re
import secrets
import subprocess
import sys
import time


def run(sql):
    subprocess.run(["wrangler", "d1", "execute", "dendrite", "--remote", "--command", sql],
                   check=True, stdout=subprocess.DEVNULL)


def main():
    if len(sys.argv) not in (2, 3) or not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", sys.argv[1]) \
            or sys.argv[2:] not in ([], ["--revoke"]):
        sys.exit(__doc__)
    source, now = sys.argv[1], int(time.time() * 1000)
    if sys.argv[2:]:
        return run(f"UPDATE hook_sources SET revoked_at = {now} WHERE source = '{source}' AND revoked_at IS NULL")
    token = secrets.token_urlsafe(32)
    digest = hashlib.sha256(token.encode()).hexdigest()
    run(f"INSERT INTO hook_sources(token_hash, source, created_at) VALUES('{digest}', '{source}', {now})")
    print(token)


if __name__ == "__main__":
    main()
