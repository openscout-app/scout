# Provider quotas

Run `scout providers usage` for usage, remaining capacity and reset times on
this machine. Add `--json` for structured output.

```sh
scout providers login claude
scout providers login codex --on <host>
scout providers usage --on <host> --cached
scout providers usage --all-hosts
scout providers map --role implementation
scout providers advise --role code_review --bias balanced
```

- `login` starts sign-in for Claude or Codex. Reading usage does not sign you in.
- `usage` accepts either one host or `--all-hosts` (visible mesh machines in
  parallel). Only `usage` supports `--all-hosts`.
- `map` shows routing recommendations. `advise` lets you choose a bias:
  `capability`, `balanced` or `quota`. Both accept `--on <host>` and `--role`.
  Neither dispatches work or binds it to an account.

## Where the numbers come from

The reader first asks the local Scout app for `/api/service-budgets`. With
`--refresh` (the default for `usage` and `map`), it asks the app to refresh
provider data. If that request fails, it tries the app's cached data.
Use `--cached` to skip the refresh request.

If the app cannot supply a usable report, the reader falls back to the
runtime's `/v1/provider-quotas?limit=200`. The report's `origin` distinguishes
`app` from `runtime`. The runtime serves passive observations: it reports
`refresh: "unsupported"` when asked to refresh. Check each window's capture
and reset times rather than treating the report generation time as a new
measurement. Unknown capacity is not zero usage.

## Watch remaining capacity

Register a local reminder with a remaining-percentage threshold and a note.
Use `--below` for low capacity or `--recover-at` for recovery. Set an optional
lifetime with `--ttl-minutes`.

```sh
scout providers watch --below 20 --note "Wrap up the current review"
scout providers watch --recover-at 60 --note "Resume the review queue"
scout providers watch --list
scout providers watch --cancel <id>
```
