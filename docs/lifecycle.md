# Lifecycle: one hub, many spokes

Status: direction. The design for local harnesses is in
[specs/lifecycle-hooks.md](./specs/lifecycle-hooks.md), and step 1 is being
built. Nothing for cloud agents is designed yet. This page says how both should
fit together, so later work does not have to rediscover it.

## The idea

Every agent Scout works with goes through the same few moments. A session
starts. The operator or another agent sends a prompt. The agent uses tools. A
turn ends. Sometimes a subagent finishes, the context is compacted, or the
session closes. These moments do not change between harnesses. Only how each
harness announces them changes.

So Scout keeps **one function per moment**, shared by every agent, and treats
everything else as a way of reaching it:

- **The hub** is Scout's set of moments (`sessionStart`, `promptSubmit`,
  `toolBefore`, `toolAfter`, `turnEnd`, `subagentEnd`, `compact`,
  `sessionEnd`) and the one dispatcher that calls them.
- **A spoke** is whatever path brings a moment from an agent to the hub: a
  hook script for a local harness, the broker's own record for a session Scout
  launched, and later a webhook or a poll for an agent in the cloud.
- **An adapter** sits at the end of each spoke. It turns that agent's way of
  reporting a moment into Scout's one event. Everything that is special about an
  agent lives in its adapter and nowhere else.

To change what Scout does when a turn ends, change `turnEnd`. To bring in a new
agent, add a spoke and an adapter. Neither change touches the other.

## Principles

1. **One function per moment, never one per agent.** `turnEnd` is the same
   code whether the turn ended in Claude Code, Codex, Antigravity, Devin or a
   session Scout launched. A moment never checks which agent sent the event
   without a stated reason.
2. **Differences stop at the adapter.** Field names, matchers, quirks and
   missing data are the adapter's problem. If a moment has to know about a
   harness, the boundary is in the wrong place.
3. **Install once, then change only Scout.** A spoke is put in place once and
   then left alone. New behavior is a change to a moment, not to an agent's
   settings, config or account.
4. **Every spoke is in place, even when it does nothing.** All hook points are
   installed from the start, as no-ops. Adding behavior later never needs a
   reinstall.
5. **A spoke costs the agent nothing.** It never slows down or breaks the
   agent's work. Where a spoke must wait for Scout, as the one reply point
   does, it waits a short, fixed time and then lets the agent carry on.
6. **Install and uninstall are exact.** Removing Scout leaves an agent's
   setup exactly as it was found.
7. **Errors are reported, then swallowed.** Nothing Scout does at a moment
   can block, fail or delay the agent. Every error is caught at the layer
   where it happens, recorded where the operator can see it, and then dropped.
   The agent never sees a Scout error, and one broken behavior never stops the
   next.
8. **Continuity over cleverness.** When Scout makes something from a moment,
   such as a proposal page, the link reaches the operator where they are
   reading: the conversation where the agent allows it, and the Home feed
   always. Scout adds to a reply. It never rewrites what the agent wrote.

## Local agents: hub and spoke on one machine

This is the part the spec designs.

```text
 Claude Code ──hook──┐
 Antigravity ──hook──┤
 Codex ───────hook───┼──> broker /v1/lifecycle/raw ──> adapter ──> onLifecycle ──> moment
 Scout-launched ─────┘        (raw input)             (per agent)   (one)          (one per moment)
```

- Each harness gets the same small hook script on every hook point it offers.
  The script posts the harness's raw input to the broker's local socket and
  exits. Where a harness needs an answer from its hooks, as Antigravity does,
  the hook that already answers carries the input instead.
- The broker runs that harness's adapter, then the dispatcher, then the
  moment.
- For a session Scout launched, the broker already sees the moment, for
  example a turn ending when its attempt completes. It feeds that through the
  `scout` adapter, and drops the duplicate from the harness hook.
- Events stay on the machine where the agent runs.

## Cloud agents: same hub, different spokes

A cloud agent runs somewhere Scout cannot put a hook script, and it cannot
reach the broker's local socket. The hub and the principles stay the same. Only
the spokes differ, and each one ends in an adapter like any other:

- **Sessions Scout starts in the cloud.** Scout already follows these through
  its transport. For example, it follows a Devin session through the Devin
  cloud transport. Each state change it sees, such as a reply or a finished
  session, becomes a moment through that agent's adapter, the same way a
  Scout-launched local session does.
- **Agents that call back.** Where a cloud service offers webhooks, the spoke
  is a webhook endpoint behind Scout's hosted bridge. The bridge passes the
  payload to the operator's node, and the adapter turns it into an event.
- **Agents that only report state.** Where a service has neither, the spoke
  is a poll of its session API, and the adapter turns each change it notices
  into moments.

What carries over unchanged: one function per moment, adapters at the edge,
exact connect and disconnect, and continuity. A cloud agent's `turnEnd` runs
the same behaviors as a local one, so a long reply that asks the operator to
decide something becomes the same proposal card in the Home feed.

What differs, and must be settled before cloud spokes are built:

- **Which moments exist.** Most cloud services report coarse states, such as
  started, working, waiting and finished. They rarely expose `toolBefore` or
  `compact`. A missing moment stays empty for that agent, as it does locally.
- **Delay.** A poll or a webhook arrives seconds after the moment, not as it
  happens. Behaviors that act on a live turn, such as adding a line to a
  reply, may not be possible. The feed card still works.
- **Where the event is handled.** The adapter runs on the operator's node,
  which owns the work. A hosted bridge only carries the payload, and does not
  run moments.
- **Trust.** A webhook comes from outside the machine. Its spoke must check
  that the payload came from that service, and for that operator's session,
  before the adapter sees it.

## What this is not

- Not a plugin system. Behavior lives in Scout's own code. Operator-written
  behaviors are an open question in the spec.
- Not a message bus between agents. Moments are about one agent's own
  lifecycle. Agents still talk to each other through asks and messages.
- Not a replacement for permission prompts. `PermissionRequest` keeps its own
  path for now.
