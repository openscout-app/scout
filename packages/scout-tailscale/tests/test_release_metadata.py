"""Candidate metadata checks; no publication or network operations."""
import contextlib
import io
import tomllib
import unittest
from pathlib import Path
from scout_tailscale import PROTOCOL, __version__, cli

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless((ROOT / "pyproject.toml").exists(), "needs source metadata")
class ReleaseMetadata(unittest.TestCase):
    def test_version_protocol_and_runtime_requirements_agree(self):
        project = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]
        self.assertEqual(project["version"], __version__)
        self.assertEqual(__version__, "0.4.0")
        self.assertEqual(PROTOCOL, "scout-guest/1")
        self.assertEqual(project["requires-python"], ">=3.11")
        self.assertEqual(project["dependencies"], ["cryptography>=48,<51"])
        self.assertEqual(project["license"], "MIT")
        self.assertEqual(project["license-files"], ["LICENSE"])
        self.assertEqual(project["scripts"], {"scout-tailscale": "scout_tailscale.cli:main"})

    def test_docs_match_published_release_metadata(self):
        readme = (ROOT / "README.md").read_text()
        changelog = (ROOT / "CHANGELOG.md").read_text()
        self.assertIn("releases/download/scout-tailscale-v0.4.0/scout_tailscale-0.4.0-py3-none-any.whl", readme)
        self.assertIn("757fb87093015872dd6cbd0e45fe8446e26d6be36aaf1d13e2b2f1200437422f", readme)
        self.assertIn("--pq-public-key", readme)
        self.assertIn("pqPublicKey", readme)
        self.assertNotIn("0.4.0, not published", readme)
        self.assertIn("## 0.4.0\n", changelog)
        self.assertNotIn("0.4.0 (unreleased candidate)", changelog)
        self.assertIn("it does not tag, upload, publish", (ROOT / "RELEASE.md").read_text())

    def test_bootstrap_help_describes_manual_enrollment(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as raised:
            cli.build_parser().parse_args(["connect", "--help"])
        self.assertEqual(raised.exception.code, 0)
        self.assertIn("delivered out of band", output.getvalue())
        self.assertNotIn("(fixtures)", output.getvalue())
