#!/usr/bin/env python3
"""Check the configured phone entry point without sending work or printing secrets."""
import argparse
import json
from pathlib import Path
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--samples', type=int, default=6)
    parser.add_argument('--interval', type=float, default=5)
    parser.add_argument('--authenticated', action='store_true',
                        help='Exchange this computer\'s local key and read project/thread lists')
    args = parser.parse_args()
    if not 1 <= args.samples <= 60 or not 0 <= args.interval <= 60:
        parser.error('samples must be 1..60 and interval 0..60')
    origin = (Path.home() / '.local/share/hapi-phone/private/public-origin.txt').read_text().strip()
    parsed = urlsplit(origin)
    if parsed.scheme != 'https' or not parsed.netloc or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
        parser.error('Configured entry must be an exact HTTPS origin')
    client = urllib.request.build_opener(NoRedirect())
    token = ''

    def request(path, payload=None):
        headers = {'Origin': origin, 'Accept': 'application/json'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        if payload is not None:
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(origin + path, data=payload, headers=headers)
        with client.open(req, timeout=20) as response:
            return response.status, json.load(response)

    if args.authenticated:
        key = json.loads((Path.home() / '.hapi/settings.json').read_text())['cliApiToken']
        try:
            _, reply = request('/api/auth', json.dumps({'accessToken': key}).encode())
            token = reply['token']
        except Exception as error:
            print(json.dumps({'phase': 'login', 'ok': False, 'errorType': type(error).__name__,
                              'httpStatus': getattr(error, 'code', None)}), flush=True)
            return 1
    paths = ['/health', '/desktop/api/projects', '/desktop/api/threads?archived=0'] if token else ['/health', '/desktop/api/projects']
    failures = 0
    for sample in range(args.samples):
        for path in paths:
            start = time.monotonic()
            status = None
            kind = ''
            try:
                status, _ = request(path)
            except urllib.error.HTTPError as error:
                status = error.code
                kind = type(error).__name__
            except Exception as error:
                kind = type(error).__name__
            expected = 401 if not token and path.startswith('/desktop/') else 200
            ok = status == expected
            failures += int(not ok)
            print(json.dumps({'sample': sample + 1, 'path': path, 'status': status, 'ok': ok,
                              'milliseconds': round((time.monotonic() - start) * 1000),
                              'errorType': kind if not ok else ''}), flush=True)
        if sample + 1 < args.samples:
            time.sleep(args.interval)
    print(json.dumps({'samples': args.samples, 'failures': failures, 'authenticated': bool(token)}))
    return int(failures != 0)


if __name__ == '__main__':
    raise SystemExit(main())
