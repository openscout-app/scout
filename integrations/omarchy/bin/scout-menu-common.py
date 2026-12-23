"""Resolve the installed public Scout CLI without depending on a source checkout."""
import json
import os
from pathlib import Path
import shutil
import subprocess


def data_home():
    return Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share')


def desktop_receipt():
    home = (os.getenv('OPENSCOUT_HOME') or os.getenv('SCOUT_HOME') or
            os.getenv('OPENSCOUT_SCOUT_HOME') or Path.home() / '.openscout')
    state = os.getenv('OPENSCOUT_STATE_DIR') or os.getenv('OPENSCOUT_SUPPORT_DIRECTORY') or Path(home) / 'state'
    current = Path(state) / 'linux-desktop/desktop-install.json'
    legacy = data_home() / 'openscout/linux-desktop/desktop-install.json'
    return legacy if not current.exists() and legacy.exists() else current


def config_home():
    return Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')


def scout_binary():
    override = os.environ.get('SCOUT_CLI_BIN')
    if override:
        selected = override
    else:
        receipt = desktop_receipt()
        selected = json.loads(receipt.read_text()).get('cliBin') if receipt.exists() else shutil.which('scout')
    if not selected or not Path(selected).is_file() or not os.access(selected, os.X_OK):
        raise ValueError('Public Scout CLI is unavailable. Reinstall this integration or set SCOUT_CLI_BIN.')
    return selected


def run_scout(args, timeout=25):
    return subprocess.run([scout_binary(), *args], capture_output=True, text=True, timeout=timeout)


def ensure_web():
    result = run_scout(['server', 'start'], timeout=20)
    if result.returncode:
        raise ValueError(result.stderr.strip() or result.stdout.strip() or 'Scout web service could not start')
    return result.stdout
