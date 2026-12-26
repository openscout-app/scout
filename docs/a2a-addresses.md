# Manage A2A addresses

Run `scout address list` to see local addresses or add `--remote` to include
edge listings. Inspect an agent with `scout address <agent>` without publishing.

## Set the audience

Choose `machine`, `owner`, `team` or `global` scope. Preview the change first:

```sh
scout address set <agent> --scope team --team <slug> --posture approve-on-effect --dry-run
```

Remove `--dry-run` to apply the change and sync to the edge. Use `--local-only`
to skip edge sync. To remove the listing and return to machine scope, run
`scout address unlist <agent>`.

## Manage access

- Grant only the actions needed: `scout address grant <agent> --principal <id> --actions discover,request,read-own`.
  Use `ungrant` with the same agent and principal to remove the grant.
- Run `scout address team list`, then `scout address team create <slug> --name <name>`
  if needed. Add a member with `scout address team add-member <slug> --principal <id>`.
- For a limited invitation, use `scout address invite create <agent> --max-uses 1`.
  Share the token privately. The recipient runs `scout address invite redeem --token-file <file>`.
  Use `scout address invite list` and `scout address invite revoke <invite-id>` to manage invitations.

## Decide pending requests

With `approve-on-effect`, dispatch waits for a local operator. Review pending
requests with `scout address approvals`, then run `scout address approve <approval-id>`
or `scout address deny <approval-id>`. Both accept `--note <text>` and require
a local operator-authenticated broker request (`OPENSCOUT_ATTRIBUTION_KEY_FILE`).

See [Scoped A2A URLs](specs/scoped-a2a-urls.md) for address and policy semantics.
