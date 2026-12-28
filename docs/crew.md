# Crew Roles

Scout separates **what kind of seat a task needs** from **which vendor model currently fills that seat**.

Model names rotate every few months. Economic and behavioral postures stay stable: a high-ceiling seat that conserves tokens for architecture and review, a balanced lane owner that drives one stream end-to-end, an abundant worker pool that runs parallel implementation and test loops, and targeted specialist seats for deep systems verification, visual polish, or independent critique.

Scout core ships with **zero hardcoded vendor model names or fallback chains**. Out of the box, your crew configuration is empty (`roles: {}`, `presets: {}`). You bind roles to concrete `RuntimeSpec` values on your own machine—by hand or co-authored with `scout-inventory` from your live harness and quota inventory—and save them as a repeatable record.

## Built-in Slot Profiles

Scout documents seven timeless slot profiles and accepts any custom role name you want to add:

| Slot | Economic & capability profile | Behavioral posture |
| --- | --- | --- |
| `architect` | Highest reasoning ceiling · scarce, premium tokens · single seat | Holds the system map, settles boundaries and contracts with the operator, cuts independent lanes, and reviews outcomes. Conserves turns and context; delegates mechanical edits and build loops. |
| `lane` | Strong judgment + high efficiency · one per active lane | Owns a coherent lane end-to-end, makes tactical calls within settled boundaries, and delegates volume to workers or targeted checks to specialists when warranted. |
| `worker` | Capable execution · low token cost / abundant quota · pool of N | Executes bounded implementation, refactors, test suites, and build-fix loops across isolated worktrees. Cost-effective enough to run in parallel. |
| `systems` | High-depth systems & verification · targeted bursts | Called in for complex runtime mechanics, process lifecycles, concurrency, package boundaries, and adversarial review. |
| `stylist` | High visual & editorial taste · targeted passes | Elevates visual hierarchy, typography, layout rhythm, and copy within the existing frame rather than spending turns on plumbing. |
| `advisor` | Second-opinion reasoning · targeted consults | Provides independent design critique, risk checks, and trade-off analysis without taking ownership of implementation. |
| `watcher` | Fresh context · short, spaced looks · one per mission or project | Compares landed work, and what people typed, with the goal and its anchors. Names what bends, with evidence. Owns no code and dispatches nothing. |

Custom slots (for example `qa`, `docs`, or `migrations`) work identically; they simply have no built-in posture description unless you add a `note`.

## File Layout & Layering

Crew bindings live in two optional JSON files:

1. **Global user record:** `~/.openscout/crew.json` (under `$OPENSCOUT_HOME` when set).
2. **Project override:** `<projectRoot>/.openscout/crew.json`.

Project overrides deep-merge per role on top of the global record:

- A project role can replace `runtime`, `fallback`, `pool`, `host`, or `note`.
- A project role that overrides an existing global role can omit `runtime` to inherit the global runtime while adjusting `pool`, `fallback`, `host`, or `note`.
- Symlinked `.openscout` directories or symlinked `crew.json` files inside a project are skipped and reported as warnings rather than followed.
- Malformed individual role or preset entries are ignored and reported without breaking valid sibling entries.
- Prototype-pollution keys (`__proto__`, `prototype`, `constructor`) are stripped.

### Schema

```json
{
  "version": 1,
  "activePreset": "balanced",
  "roles": {
    "architect": {
      "runtime": "<harness>/<model>",
      "note": "Boundaries, design decisions, and final review"
    },
    "worker": {
      "runtime": "<harness>/<model>",
      "fallback": ["<fallback-harness>/<model>"],
      "pool": 4
    },
    "systems": {
      "runtime": "<harness>/<model>/<effort>",
      "host": "build-host",
      "fallback": ["<local-harness>/<model>"]
    }
  },
  "presets": {
    "balanced": {
      "note": "Everyday mix across local harnesses",
      "roles": {
        "architect": { "runtime": "<harness>/<model>" },
        "worker": { "runtime": "<harness>/<model>", "pool": 4 }
      }
    }
  }
}
```

Each `runtime` and `fallback` entry uses Scout's `RuntimeSpec` grammar (`<harness>[/<model>[/<effort>]]`).

## Watcher Setups

A **watcher** looks in on a mission or a project at an interval. It compares what landed with the goal and says so when something bends. Between looks, code checks whether anything changed. When nothing did, no model is called and no message is sent.

A **setup** is a named way to watch. Setups live next to roles in `crew.json`:

```json
{
  "version": 1,
  "roles": { "watcher": { "runtime": "<harness>/<model>" } },
  "setups": {
    "design-watcher": {
      "seat": "watcher",
      "every": "4h",
      "paths": ["src/ui"],
      "anchors": ["STORY.md"],
      "instructions": "Hold the row spacing and the one-thing-at-a-time rule."
    }
  }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `seat` (or `role`) | `watcher` | The crew role that looks. It must resolve to a local Codex or Claude runtime, because Scout can start only those read-only. |
| `every` | `1h` | The interval, from `5m` to `30d`. |
| `session` | `fresh` | `fresh` starts a new session for each look. `warm` resumes the last one, and starts fresh when it is gone. |
| `paths` | everything | Paths or globs in the project. A commit outside them does not wake the watcher. |
| `anchors` (or `read`) | none | What to compare against: files in the project, or `https:`, `studio:` and `show:` refs. A file is read and hashed. Scout does not fetch a ref, so change the ref when the thing it names changes. |
| `instructions` | none | Text, `{"file": "<path in the project>"}` or `{"skill": "<name>"}`. |
| `executionMode` | by scope | `work` for a mission, `workload` for a project. |
| `note` | none | A note for people. |

The setup named `watcher` is built in and uses the defaults, so `crew.json` needs only the role. A project setup overrides the global one field by field. An unknown or invalid field refuses the whole setup, so a typing mistake never widens what a watcher reads.

**A setup never runs by itself.** Attach it in one of three ways:

```bash
# To a project
scout role assign --role watcher --setup design-watcher --project .

# To a mission that is already running
scout role assign --role watcher --mission work-run-1234abcd --every 1h --anchor STORY.md

# With the work, from the start
scout work --swarm --watch design-watcher "Ship the new inbox"
```

A project can also declare its watchers in `<project>/.openscout/crew.json`:

```json
{ "version": 1, "watchers": ["design-watcher", { "setup": "watcher", "every": "1d" }] }
```

Declaring them starts nothing. `scout crew check` validates the list, and `scout crew arm` starts what it declares and stops the declared watchers that are no longer in it. A `watchers` list in the global file is reported and ignored. An attached watcher keeps the settings it was attached with; assign or arm it again to change them.

See [The Watcher Role](./agents-and-collaboration.md#the-watcher-role) for what a look reads and who hears about it.

## Co-Authoring `crew.json` with `scout-inventory`

Rather than guessing which harnesses are installed or where your active subscription quota sits, inspect your machine first:

```bash
scout runtimes
scout providers usage
```

If you use the `scout-inventory` skill, your coding agent inspects the installed harnesses, authentication status, and live quota windows on your host, then proposes concrete `scout crew set` bindings that match each slot's economic profile. Once you approve the bindings, `crew.json` keeps them repeatable across sessions and repositories.

## Managing Crew Bindings (`scout crew`)

```bash
# Inspect configured roles, presets, built-in slot profiles, and any config warnings
scout crew list
scout crew list --json

# Bind a role globally
scout crew set worker <harness>/<model> --pool 4 --fallback <fallback-harness>/<model> --note "Parallel build and test loops"

# Override a role for the current project only
scout crew set worker <harness>/<model> --pool 6 --project

# Remove a role binding
scout crew unset worker --project

# Save and switch named presets
scout crew preset save sprint --note "High-throughput implementation pass"
scout crew preset list
scout crew preset use sprint

# Check every configured role and fallback rung against live local harnesses and reachable mesh hosts,
# and every watcher the project declares
scout crew check
scout crew check --json

# Start the watchers the project declares
scout crew arm
```

## Asking by Role (`scout ask --role` and MCP `ask`)

Once a role is configured, ask by posture instead of remembering exact model strings:

```bash
scout ask --role worker "Run the package test suite and fix failing assertions"
scout ask --role systems --project ./packages/runtime "Audit shutdown race conditions"
```

Through MCP:

```json
{
  "role": "systems",
  "projectPath": ".",
  "body": "Review the concurrency boundary and report findings."
}
```

Resolution rules:

1. **Explicit `runtime` or `to` always takes precedence.** Passing `--runtime <spec>`, `--harness <name>`, `--profile <name>`, or `--to <target>` overrides `--role` without error.
2. **Live reachability gating.** When resolving a role, Scout checks whether the primary harness is installed and configured locally (and whether `host` answers on the mesh when `host` is set). If unavailable, Scout walks `fallback` in order and picks the first reachable rung.
3. **Actionable unconfigured errors.** Asking for an unconfigured role fails immediately with an error pointing to `scout crew set <role> <runtime>`.

## `whoami` Integration

Both `scout whoami` and the MCP `whoami` tool surface a compact `crew` summary when crew roles or an active seat are present:

- Only roles that currently resolve to an available local harness or reachable mesh target are advertised.
- When a session was launched with a role (`OPENSCOUT_CREW_ROLE`), `whoami` includes its `activeSeat` posture so the agent understands the token economics and behavioral expectations of its seat.

## Using Crew Roles in Scout Swarms

Every configured role can also be passed directly to `scout work --swarm` or MCP `work_start` (`--workers architect,worker,systems`, `--synthesize architect`, or `role@host`). See [Scout Swarms](./swarms.md) for execution modes, worktree isolation boundaries, and Scout Board planning.
