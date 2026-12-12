# Connect a Linux guest directly to Scout

A Linux VM can reach one owner's runtime over Tailscale without a hosted
Scout service. It needs two separate permissions: restricted network access
and a key-bound Scout guest grant. Do not install a Scout runtime on the guest.
This guide uses out-of-band bootstrap import, not hosted profile pairing.

The owner-side `scout mesh guests` commands require Scout `0.7.2+` for hybrid
post-quantum (`Ed25519 + ML-DSA-65`) signing, and a post-`0.8.4` runtime
carrying `#611` (`transportReady: true`) for automatic guard-protected
Tailscale TLS without joining a peer mesh. Use the published
[`scout-tailscale-v0.4.0`](https://github.com/openscout-app/scout/releases/tag/scout-tailscale-v0.4.0)
wheel (`sha256: 757fb87093015872dd6cbd0e45fe8446e26d6be36aaf1d13e2b2f1200437422f`).

## Prerequisites

- A fresh Ubuntu 24.04 VM with sudo, `curl`, and a Python 3.11+ interpreter
  linked against **OpenSSL 3.5+** (for `X25519MLKEM768` hybrid TLS). Note:
  Ubuntu 24.04's system `python3` links OpenSSL 3.0.13, which cannot complete
  Scout's post-quantum TLS handshake even with `cryptography>=48` installed;
  use `uv` (`--python 3.14`) or another OpenSSL 3.5+ Python build and verify
  `ssl.OPENSSL_VERSION` before enrolling. A normal Tailscale installation needs
  a usable `/dev/net/tun` and daemon privileges. Restricted containers need
  separate network setup; this guide does not configure a userspace-networking
  proxy.
- The owner runs Scout on the destination host with a signed node card and the
  intended agents. On runtimes carrying `#611` (post-`0.8.4`), approving a
  guest grant binds guard-protected Tailscale TLS automatically (no pre-existing
  listener or unmanaged mesh join is required). Check `transportReady: true` in
  `grant.json` in step 4; if missing or `false`, update the destination runtime
  or verify Tailscale is up before handing off the bootstrap.
- A tailnet administrator able to configure policy and issue a restricted
  auth key. Reachability does not grant Scout authority.

## 1. Owner: restrict network access before enrollment

Review the [policy fragment](examples/scout-guest-policy.json). Replace its
example IPs with the intended runtime and another actual tailnet node. Merge
it into the existing policy; do not replace the whole policy with the fragment.
It grants `tag:scout-guest` TCP access to the runtime's port 43110 only.
Use the runtime's actual advertised port if different.

Remove or exclude overlapping broad allows for this guest from both ACLs and
grants. Adding one narrow allow does not subtract broader access. Include
negative tests for SSH, other runtime/admin ports, and the other nodes that
matter in this tailnet. Save the resulting policy in Tailscale's policy editor
and require its assertions to pass. Local JSON parsing is not a substitute for
that validation. See the official
[policy tests](https://tailscale.com/docs/reference/syntax/policy-file#tests).

Issue a short-lived, non-reusable auth key with only `tag:scout-guest`. For a
disposable VM, choose an ephemeral device; for a persistent assistant, choose
and document its device renewal/removal policy. Auth-key expiry does not revoke
an already enrolled device or a Scout grant. Tagged-device key expiry also has
its own policy. See [auth keys](https://tailscale.com/docs/features/access-control/auth-keys)
and [ephemeral devices](https://tailscale.com/docs/features/ephemeral-nodes).

Deliver the key through the VM's secret facility as an owner-only file, for
example `/run/secrets/scout-tailnet-key`. Never paste its value into chat,
command arguments, shell history, logs, or the bootstrap JSON.

## 2. Guest: install and join Tailscale

For Ubuntu 24.04 only, use Tailscale's signed package repository:

```sh
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg -o tailscale-keyring.gpg &&
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list -o tailscale.list &&
sudo mkdir -p --mode=0755 /usr/share/keyrings &&
sudo install -m 0644 tailscale-keyring.gpg /usr/share/keyrings/tailscale-archive-keyring.gpg &&
sudo install -m 0644 tailscale.list /etc/apt/sources.list.d/tailscale.list &&
sudo apt-get update && sudo apt-get install tailscale &&
sudo systemctl enable --now tailscaled &&
sudo tailscale up --auth-key=file:/run/secrets/scout-tailnet-key --advertise-tags=tag:scout-guest --accept-routes=false --ssh=false &&
tailscale status
```

Choose the correct repository for another distro from
[Tailscale's package instructions](https://pkgs.tailscale.com/stable/).
The `file:` input keeps the key out of argv; check that the installed version
supports it with `tailscale up --help`. See the official
[`tailscale up` reference](https://tailscale.com/docs/reference/tailscale-cli/up).
Remove the consumed key through the secret facility. Do not enable Tailscale
SSH, subnet advertisement, exit-node routing, Serve, or Funnel for this flow.
Use a fresh VM; do not reset an existing device's networking flags blindly.

Validate the Tailscale policy assertions in Tailscale's policy editor before
adding a Scout grant, and verify negative rules (for example, TCP 22, other
admin ports, and unrelated tailnet nodes are blocked). On runtimes with
ephemeral guest TLS (`#611`), the Scout TLS listener on port 43110 opens only
after the owner approves the guest grant in step 4 — check positive port 43110
connectivity after step 4, not before.

## 3. Guest: install the client (OpenSSL 3.5+) and generate keys

Download the published `scout-tailscale-v0.4.0` wheel and verify its SHA-256
checksum. Install it with a Python interpreter linked against **OpenSSL 3.5+**
(for example via `uv --python 3.14`, since Ubuntu 24.04's system `python3`
links OpenSSL 3.0.13) and confirm `ssl.OPENSSL_VERSION` before creating keys:

```sh
curl -fL -o scout_tailscale-0.4.0-py3-none-any.whl \
  https://github.com/openscout-app/scout/releases/download/scout-tailscale-v0.4.0/scout_tailscale-0.4.0-py3-none-any.whl &&
printf '%s  %s\n' '757fb87093015872dd6cbd0e45fe8446e26d6be36aaf1d13e2b2f1200437422f' 'scout_tailscale-0.4.0-py3-none-any.whl' | sha256sum -c - &&
uv venv --python 3.14 "$HOME/.local/share/scout-tailscale" &&
"$HOME/.local/share/scout-tailscale/bin/python" -c 'import ssl; print(ssl.OPENSSL_VERSION)' &&
uv pip install --python "$HOME/.local/share/scout-tailscale/bin/python" --only-binary=:all: ./scout_tailscale-0.4.0-py3-none-any.whl &&
SCOUT_CLIENT="$HOME/.local/share/scout-tailscale/bin/scout-tailscale" &&
"$SCOUT_CLIENT" --version &&
"$SCOUT_CLIENT" --json key > guest-public-key.json
```

Confirm the printed OpenSSL line is **OpenSSL 3.5.0 or newer**; stop if it
reports 3.0.x. Stop if checksum verification or installation fails. Do not use
sudo pip, disable TLS verification, overwrite the full `scout` CLI, or start a
runtime on the guest.
Share both the `publicKey` (Ed25519) and `pqPublicKey` (ML-DSA-65) values with
the owner. Keep client state and its private key files (`key.pem`, `pq.key`)
persistent and owner-only. `SCOUT_TAILSCALE_HOME` selects a separate state
directory when needed; changing it also changes the identity.

## 4. Owner: grant exact agent access

On the runtime's own machine, choose a future expiry and exact allowed agent:

```sh
scout mesh guests grant --public-key '<guest-public-key>' --pq-public-key '<guest-pq-public-key>' --label 'linux-guest' --agent '<agent-id>' --expires-at '<future-ISO-timestamp-with-timezone>' --request-id 'linux-guest-approval-1' --json > grant.json
```

Before handing `grant.json` to the guest, verify that it reports
`"transportReady": true` and that `bootstrap.card` contains a reachable
`https://` Tailscale endpoint and a 64-hex `tls.spkiFingerprint`. If
`transportReady` is missing or `false`, confirm Tailscale is up and that the
destination runtime is on a release carrying `#611` (post-`0.8.4`). Repeat
`--agent` for more exact IDs. The runtime caps expiry at 30 days; read
the effective expiry in the response. Reuse the request ID after a lost response.
Deliver `grant.json` privately and verify its `bootstrap.nodeKeyId` with the
guest over a separate trusted channel. The file contains private network
inventory and public grant metadata, not the guest's private key.

## 5. Guest: connect, ask, and check denial

With the grant installed and `transportReady: true`, the runtime's Tailscale
TLS listener on port 43110 is open. Use a reachable HTTPS endpoint from the
signed card, not the runtime's privileged loopback port or an invented address:

```sh
"$SCOUT_CLIENT" connect --bootstrap grant.json --node-key '<independently-verified-node-key-id>' --endpoint '<advertised-tailnet-HTTPS-endpoint>' --proxy direct
"$SCOUT_CLIENT" doctor
"$SCOUT_CLIENT" who
"$SCOUT_CLIENT" ask --to '<agent-id>' --wait 20 'Describe the work you can accept.'
```

Keep the resulting request ID. If acceptance or result delivery is lost, use
`ask --resume '<request-id>'` or `wait '<request-id>'` with this same client
state. Do not recreate the task on another machine. An ask to an agent outside
the grant must fail. Signed, pinned reachability and a completed ask/result
are the acceptance test; Tailscale status or `/v1/node` alone is insufficient.
A grant permits an agent to use its own tools; it is not a sandbox for them.

## 6. Owner: revoke; guest: verify and forget

```sh
# Owner, on the runtime's machine:
scout mesh guests revoke --request-id 'linux-guest-approval-1' --json
# Guest, using the original state:
"$SCOUT_CLIENT" doctor
"$SCOUT_CLIENT" disconnect
```

After owner revocation, a further signed operation with the old grant must be
denied. `doctor` must not report an active grant. Disconnect only forgets local
state; it does not revoke runtime access. Revocation does not cancel accepted
work or erase results already delivered. The administrator must also remove
the device from the tailnet when network access should end; revoking the
admission auth key alone does not remove that device.

## Validation status

The grant/bootstrap, signed TLS ask/result, scope denial, retry, and revocation
path is covered by isolated runtime/Python fixtures. Policy examples and shell
syntax are checked locally. No Linux VM has been enrolled for this change.
Distro installation, real tailnet policy enforcement, real network denial,
and a cross-machine Linux acceptance run remain operator-run release gates.
