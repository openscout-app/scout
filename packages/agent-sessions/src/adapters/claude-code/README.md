# Claude Code Adapter Support Files

This directory holds the Claude Code adapter implementation and its local support
material. The runnable adapter entrypoint is [adapter.ts](./adapter.ts).

## Formal Spec

- [adapter.spec.json](./adapter.spec.json)

## References

- [references/current-implementation-protocol.md](./references/current-implementation-protocol.md)

The Claude Code adapter currently uses the local stream-json integration
documented in the implementation comments and encoded in the adapter itself.

## Sign-in for unattended runs

A run Scout starts uses Claude's stored login, which has a time limit. To use a
long-lived token instead, run `claude setup-token` and store the result in the
Keychain as `CLAUDE_CODE_OAUTH_TOKEN`, where `secret get CLAUDE_CODE_OAUTH_TOKEN`
prints it. Scout adds it to the run's environment only. It reads the entry again
after a minute, so a replaced token needs no restart.

Scout does not look it up when the run already sets a Claude credential, a base
URL other than `https://api.anthropic.com`, a cloud provider, or `CLAUDE_CONFIG_DIR`. Set `OPENSCOUT_SECRET_BIN` to
another command's path, or to an empty value to turn the lookup off.

Claude sessions that the runtime opens in tmux use the token too. Their launch
shell reads it from `secret`, so the launch file never holds it. Terminals that
a person opens are not changed.
[claude-credential.ts](../../claude-credential.ts) is the implementation.
