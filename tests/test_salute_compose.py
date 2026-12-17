import os
from pathlib import Path
import subprocess
import shutil
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class SaluteComposeTests(unittest.TestCase):
    def test_override_mounts_token_directory_for_rotation(self):
        with tempfile.TemporaryDirectory() as directory:
            for name in ('docker-compose.yml', 'docker-compose.salute.yml'):
                shutil.copyfile(ROOT / name, Path(directory) / name)
            env_file = Path(directory) / '.env'
            env_file.write_text('HOST_PORT=4020\n')
            token_dir = Path(directory) / 'tokens'
            token_dir.mkdir()
            env = dict(os.environ, SALUTE_TOKEN_DIR=str(token_dir))
            result = subprocess.run(['docker', 'compose', '--project-directory', directory,
                '--env-file', str(env_file), '-f', str(Path(directory) / 'docker-compose.yml'),
                '-f', str(Path(directory) / 'docker-compose.salute.yml'), 'config', '--format', 'json'],
                env=env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            import json
            service = json.loads(result.stdout)['services']['human4ai']
            self.assertEqual(service['environment']['SALUTE_TOKEN_FILE'], '/run/human4ai-salute/tokens.json')
            volume = next(x for x in service['volumes'] if x['target'] == '/run/human4ai-salute')
            self.assertEqual(volume['source'], str(token_dir))
            self.assertFalse(volume.get('read_only', False))
