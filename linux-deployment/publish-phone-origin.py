#!/usr/bin/env python3
"""Publish one verified HTTPS origin to local config and private binding notes.

Does not start services or contact a server. Call only after checking the new
entry point; callers restart the services when the origin changes.
"""
import argparse
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit


def atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + '.', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def publish(origin: str, state: Path, environment: Path) -> bool:
    parsed = urlsplit(origin)
    if (not re.fullmatch(r'https://[a-zA-Z0-9.-]+(?::[0-9]+)?', origin)
            or not parsed.hostname or parsed.port == 0
            or any(not re.fullmatch(r'[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?', label)
                   for label in parsed.hostname.split('.'))):
        raise ValueError('Expected an exact HTTPS origin without credentials, path or query')
    # Accessing port also validates its range before any file is changed.
    _ = parsed.port
    origin_file = state / 'public-origin.txt'
    previous = origin_file.read_text().strip() if origin_file.exists() else ''
    binding = state / 'phone-binding.txt'
    updated_binding = None
    if binding.exists():
        updated_binding, count = re.subn(r'(?m)^(连接地址[：:]\s*)https://\S+[^\S\n]*$',
                                        lambda match: match[1] + origin, binding.read_text())
        if count != 1:
            raise ValueError('Private binding file must contain exactly one connection address')
    variables = ['HAPI_PUBLIC_URL', 'HAPI_PUBLIC_ORIGIN',
                 'HAPI_PROXY_PUBLIC_ORIGIN', 'HAPI_DESKTOP_PUBLIC_ORIGIN']
    atomic_write(environment, ''.join(f'{name}={origin}\n' for name in variables))
    if updated_binding is not None:
        atomic_write(binding, updated_binding)
    # Commit marker last: failed earlier writes are repaired by the next run.
    atomic_write(origin_file, origin + '\n')
    return previous != origin


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('--state-dir', type=Path,
                        default=Path.home() / '.local/share/hapi-phone/private')
    parser.add_argument('--environment-file', type=Path,
                        default=Path.home() / '.config/hapi-phone/public-origin.env')
    args = parser.parse_args()
    changed = publish(args.origin, args.state_dir, args.environment_file)
    print('changed' if changed else 'unchanged')


if __name__ == '__main__':
    main()
