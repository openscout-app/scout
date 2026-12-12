"""Priority 2 Python connector compatibility gate against the real TypeScript guest gate.

Covers the full scout-tailscale 0.4.0 lifecycle across delayed approval/transport
readiness, node restart persistence, natural grant expiry, and explicit revocation.
"""

import base64
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from scout_tailscale import cli
from scout_tailscale.core import GuestClient, GuestError, Store, pair
from scout_tailscale.signing import CLAIM_CONTEXT, load_public_key_b64

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "fixture" / "guest-fixture.ts"
RUNTIME = ROOT.parent / "runtime" / "src" / "broker-guest-http-routes.ts"

sys.path.insert(0, str(Path(__file__).parent))
from test_fixture_e2e import free_port  # noqa: E402


class ManagedFixture:
    def __init__(self, state_dir: Path, port: int, admin: int, label: str = "macbook", agents: str = "fixture.echo"):
        self.state_dir = state_dir
        self.port = port
        self.admin = admin
        self.label = label
        self.agents = agents
        self.process: subprocess.Popen | None = None
        self.info: dict = {}

    def start(self) -> dict:
        marker = self.state_dir / "fixture.json"
        if marker.exists():
            marker.unlink()
        self.process = subprocess.Popen(
            [
                "bun", str(FIXTURE), "serve",
                "--host", "127.0.0.1",
                "--port", str(self.port),
                "--admin", str(self.admin),
                "--state", str(self.state_dir),
                "--label", self.label,
                "--agents", self.agents,
                "--reply-delay-ms", "100",
                "--advertise", f"https://127.0.0.1:{self.port}",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.time() + 30
        while not marker.exists():
            if time.time() > deadline or self.process.poll() is not None:
                raise RuntimeError(f"fixture {self.label} did not start")
            time.sleep(0.05)
        self.info = json.loads(marker.read_text())
        return self.info

    def stop(self) -> None:
        if self.process and self.process.poll() is None:
            self.process.terminate()
            self.process.wait(10)
        self.process = None

    def grant(
        self,
        public_key: str,
        pq_public_key: str,
        request_id: str,
        targets: str = "fixture.echo",
        expires_ms: int | None = None,
    ) -> dict:
        cmd = [
            "bun", str(FIXTURE), "grant",
            "--admin", str(self.admin),
            "--public-key", public_key,
            "--pq-public-key", pq_public_key,
            "--request-id", request_id,
            "--targets", targets,
        ]
        if expires_ms is not None:
            cmd += ["--expires-ms", str(expires_ms)]
        out = subprocess.run(cmd, check=True, capture_output=True, text=True)
        return json.loads(out.stdout)

    def revoke(self, request_id: str) -> None:
        subprocess.run(
            ["bun", str(FIXTURE), "revoke", "--admin", str(self.admin), "--request-id", request_id],
            check=True,
            capture_output=True,
        )


GATE_REQUIRED = os.environ.get("SCOUT_CONNECTIONS_GATE_REQUIRED") == "1"


@unittest.skipUnless(GATE_REQUIRED or (shutil.which("bun") and RUNTIME.exists()), "needs bun and the repo runtime")
class MuseJourneyGate(unittest.TestCase):
    def setUp(self):
        if GATE_REQUIRED:
            self.assertIsNotNone(shutil.which("bun"), "bun is required for the connections compatibility gate")
            self.assertTrue(RUNTIME.exists(), f"runtime guest routes missing at {RUNTIME}")
        self.dir = Path(tempfile.mkdtemp())
        self.fixture = ManagedFixture(self.dir / "macbook", free_port(), free_port())
        self.fixture.start()

    def tearDown(self):
        self.fixture.stop()
        shutil.rmtree(self.dir, ignore_errors=True)

    def run_cli(self, home: Path, *argv: str):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"SCOUT_TAILSCALE_HOME": str(home), "SCOUT_TAILSCALE_PROXY": "direct"}), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = cli.main(["--json", *argv])
        return code, json.loads(out.getvalue() or "{}")

    def test_delayed_activation_then_restart_then_revoke(self):
        home = self.dir / "muse-client"
        _, key = self.run_cli(home, "key")
        polls = {"count": 0}
        claim_holder: dict = {}

        def hosted(url: str, body: dict):
            if url.endswith("/join"):
                # Verify hybrid PQ public key is always sent on join.
                self.assertEqual(body["public_key"], key["publicKey"])
                self.assertEqual(body["pq_public_key"], key["pqPublicKey"])
                return 200, {
                    "mode": "direct",
                    "client_key_id": key["keyId"],
                    "device_code": "cd" * 32,
                    "user_code": "BCDF-GHJK",
                    "interval": 1,
                    "expires_in": 600,
                }
            # Verify the Ed25519 claim proof on every poll, matching the hosted service.
            self.assertEqual(body["device_code"], "cd" * 32)
            pub = load_public_key_b64(key["publicKey"])
            pub.verify(base64.b64decode(body["proof"]), f"{CLAIM_CONTEXT}\n{body['device_code']}".encode())
            polls["count"] += 1
            if polls["count"] < 3:
                # Owner approved locally, still waiting for Tailscale TLS / hosted activation.
                return 400, {"error": "authorization_pending"}
            if not claim_holder:
                claim_holder["claim"] = self.fixture.grant(key["publicKey"], key["pqPublicKey"], "req-delayed-1")
            return 200, claim_holder["claim"]

        with mock.patch.dict(os.environ, {"SCOUT_TAILSCALE_HOME": str(home), "SCOUT_TAILSCALE_PROXY": "direct"}):
            paired = pair(Store(home), "arach", "muse", sleep=lambda _: None, post=hosted)
        self.assertEqual(polls["count"], 3)
        self.assertEqual(paired["grant"]["id"], claim_holder["claim"]["bootstrap"]["grantId"])
        self.assertEqual(paired["node"]["id"], self.fixture.info["nodeId"])

        # Authenticated whoami + scoped ask before restart.
        code, who = self.run_cli(home, "who")
        self.assertEqual((code, [a["id"] for a in who["agents"]]), (0, ["fixture.echo"]))
        code, ask_before = self.run_cli(home, "ask", "--to", "fixture.echo", "--wait", "10", "before restart")
        self.assertEqual((code, ask_before["state"]), (0, "completed"), ask_before)
        self.assertIn("before restart", ask_before["output"])

        # Restart the node process on the same state directory (same node key, TLS pin, SQLite grant).
        self.fixture.stop()
        restarted_info = self.fixture.start()
        self.assertEqual(restarted_info["nodeKeyId"], claim_holder["claim"]["bootstrap"]["nodeKeyId"])
        self.assertEqual(restarted_info["tlsSpkiFingerprint"], claim_holder["claim"]["bootstrap"]["card"]["tls"]["spkiFingerprint"])

        code, who_after = self.run_cli(home, "who")
        self.assertEqual((code, [a["id"] for a in who_after["agents"]]), (0, ["fixture.echo"]))
        code, ask_after = self.run_cli(home, "ask", "--to", "fixture.echo", "--wait", "10", "after restart")
        self.assertEqual((code, ask_after["state"]), (0, "completed"), ask_after)
        self.assertIn("after restart", ask_after["output"])

        # Revoke fails closed immediately.
        self.fixture.revoke("req-delayed-1")
        code, revoked_who = self.run_cli(home, "who")
        self.assertEqual(code, 4, revoked_who)
        with mock.patch.dict(os.environ, {"SCOUT_TAILSCALE_HOME": str(home), "SCOUT_TAILSCALE_PROXY": "direct"}):
            with self.assertRaises(GuestError) as caught:
                GuestClient(Store(home)).ask("fixture.echo", "post-revoke", "req-post-revoke-1")
        self.assertEqual(caught.exception.status, 401)

    def test_expired_grant_fails_closed_in_connector(self):
        home = self.dir / "muse-expiring"
        _, key = self.run_cli(home, "key")
        claim = self.fixture.grant(key["publicKey"], key["pqPublicKey"], "req-expiring-1", expires_ms=1800)
        bootstrap_path = self.dir / "expiring.json"
        bootstrap_path.write_text(json.dumps(claim))

        code, connected = self.run_cli(
            home, "connect",
            "--bootstrap", str(bootstrap_path),
            "--node-key", self.fixture.info["nodeKeyId"],
            "--endpoint", f"https://127.0.0.1:{self.fixture.port}",
        )
        self.assertEqual((code, connected.get("verified")), (0, True), connected)
        code, who = self.run_cli(home, "who")
        self.assertEqual(code, 0, who)

        # Poll up to a bounded deadline until the grant naturally expires.
        deadline = time.time() + 6.0
        expired_who = {}
        while time.time() < deadline:
            code, expired_who = self.run_cli(home, "who")
            if code == 4:
                break
            time.sleep(0.15)
        self.assertEqual(code, 4, expired_who)
        with mock.patch.dict(os.environ, {"SCOUT_TAILSCALE_HOME": str(home), "SCOUT_TAILSCALE_PROXY": "direct"}):
            with self.assertRaises(GuestError) as caught:
                GuestClient(Store(home)).ask("fixture.echo", "after expiry", "req-after-expiry-1")
        self.assertEqual(caught.exception.status, 401)


if __name__ == "__main__":
    unittest.main()
