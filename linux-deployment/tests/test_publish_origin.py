import importlib.util
from pathlib import Path
import tempfile
import unittest
import subprocess
import os


SCRIPT = Path(__file__).resolve().parents[1] / 'publish-phone-origin.py'
spec = importlib.util.spec_from_file_location('publish_origin', SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PublishOriginTests(unittest.TestCase):
    def test_tunnel_rotation_updates_all_files_before_restart_using_isolated_fakes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            private = root / 'private'
            private.mkdir()
            (private / 'public-origin.txt').write_text('https://old.trycloudflare.com\n')
            (private / 'phone-binding.txt').write_text('连接地址：https://old.trycloudflare.com\n连接密钥：synthetic\n')
            fake = root / 'cloudflared'
            fake.write_text('#!/bin/bash\nwhile [ "$#" -gt 0 ]; do\n'
                            'if [ "$1" = "--logfile" ]; then shift; log="$1"; fi\nshift\ndone\n'
                            'echo "https://new.trycloudflare.com" > "$log"\n')
            fake.chmod(0o700)
            control = root / 'systemctl'
            control.write_text('#!/bin/bash\n'
                               'grep -q "连接地址：https://new.trycloudflare.com" "$HAPI_PHONE_ROOT/private/phone-binding.txt" || exit 9\n'
                               'echo "$*" > "$HAPI_PHONE_ROOT/restarted"\n')
            control.chmod(0o700)
            environment = dict(os.environ, HAPI_PHONE_ROOT=str(root), HAPI_CLOUDFLARED=str(fake),
                               HAPI_PHONE_ENV_FILE=str(root / 'origin.env'), PATH=str(root) + ':' + os.environ['PATH'])
            result = subprocess.run(['bash', str(SCRIPT.with_name('start-quick-tunnel.sh'))],
                                    env=environment, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('restart', (root / 'restarted').read_text())
            self.assertNotIn('synthetic', result.stdout + result.stderr)

    def test_rotation_updates_binding_without_changing_secret_or_other_computers(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / 'private'
            state.mkdir()
            old = 'https://old.trycloudflare.com'
            new = 'https://computer.example.ts.net'
            binding = state / 'phone-binding.txt'
            binding.write_text('电脑：synthetic\n连接地址：' + old + '\n连接密钥：synthetic-secret\n其他电脑：https://other.example\n')
            (state / 'public-origin.txt').write_text(old + '\n')
            env = root / 'config/public-origin.env'
            self.assertTrue(module.publish(new, state, env))
            self.assertIn('连接地址：' + new, binding.read_text())
            self.assertNotIn(old, binding.read_text())
            self.assertIn('连接密钥：synthetic-secret', binding.read_text())
            self.assertIn('其他电脑：https://other.example', binding.read_text())
            self.assertEqual((state / 'public-origin.txt').read_text(), new + '\n')
            self.assertEqual(env.read_text().count(new), 4)
            for file in [binding, state / 'public-origin.txt', env]:
                self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertFalse(module.publish(new, state, env))

    def test_same_origin_repairs_stale_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            origin = 'https://current.example'
            (root / 'public-origin.txt').write_text(origin + '\n')
            (root / 'phone-binding.txt').write_text('连接地址：https://stale.example\n')
            self.assertFalse(module.publish(origin, root, root / 'origin.env'))
            self.assertEqual((root / 'phone-binding.txt').read_text(), '连接地址：' + origin + '\n')

    def test_invalid_origin_and_unknown_binding_format_leave_files_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binding = root / 'phone-binding.txt'
            binding.write_text('Unknown binding format with synthetic secret\n')
            for origin in ['http://example.com', 'https://user@example.com', 'https://example.com/path',
                           'https://example.com\nEVIL=1', 'https://example.com:70000', 'https://valid.example']:
                with self.subTest(origin=origin), self.assertRaises(ValueError):
                    module.publish(origin, root, root / 'origin.env')
                self.assertFalse((root / 'origin.env').exists())
                self.assertFalse((root / 'public-origin.txt').exists())
                self.assertEqual(binding.read_text(), 'Unknown binding format with synthetic secret\n')


if __name__ == '__main__':
    unittest.main()
