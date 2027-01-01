# Plays

A play is a saved collaboration in one Markdown file. The file names who takes
part, the role they share and the brief they all receive. Run it again with a
new question instead of writing the same asks by hand.

Version 1 does one thing: it asks two or more participants the same question in
separate sessions, and you compare the answers. For a team that shares work or
merges its results, see [Scout Swarms](swarms.md).

## Write a play

Save this as `plays/second-opinion.md`:

```markdown
---
name: second-opinion
version: 1
description: Ask a standing reviewer and a fresh one the same question.
role: reviewer
participants:
  standing:
    agent: session-abc123-def456
    continuity: continue
  newcomer:
    profile: opus
    continuity: fresh
inputs:
  question: required
  context:
    default: "(no background file)"
returns: About 400 words.
---

Give your own judgment.

Question: {{question}}

Background: {{context}}
```

Save the role as `.agents/reviewer/instructions.md`, next to the `plays` folder:

```markdown
# Reviewer

Read the evidence first. Separate what you checked from what you assume.
Do not change files.
```

## Preview, run, compare

1. Preview the play. This step sends nothing.

   ```bash
   scout play plays/second-opinion.md --set question="Is this API ready?" --dry-run
   ```

   The preview shows each participant, the exact brief and a preview hash.

2. Run that preview. The preview prints this command for you.

   ```bash
   scout play plays/second-opinion.md --set question="Is this API ready?" --expect <preview-hash>
   ```

3. Wait for the answers.

   ```bash
   scout play wait <work-id>
   ```

`scout play status <work-id>` shows the same result without waiting.

## Frontmatter

Scout accepts only these keys. An unknown or repeated key is an error.

| Key | Value |
| --- | --- |
| `name` | Required. Letters, digits, `-` and `_` |
| `version` | Required. `1` |
| `participants` | Required. Two or more, each with its own label |
| `description` | One line of purpose |
| `role` | The name of a shared role |
| `inputs` | `<name>: required`, or `<name>` with a `default` text |
| `returns` | Text added to the end of the brief |
| `sources` | Notes for readers. Scout does not use them |
| `mode`, `require`, `synthesize`, `independent` | Optional. Only `panel`, `all`, `none` and `true` are supported |

### Participants

A participant is one of these:

- **A session that continues.** Set `agent` to a Scout agent id and
  `continuity: continue`. Scout continues that exact session on this machine.
- **A fresh session.** Set `profile` to a launch profile and
  `continuity: fresh`. Each run starts a new session in the `--project` folder.

Add `expect` to check what Scout finds before it sends anything:

```yaml
participants:
  standing:
    agent: session-abc123-def456
    continuity: continue
    expect:
      harness: claude
      model: claude-opus-5-6
      nativeSession: 11111111-2222-4333-8444-555555555555
```

If the harness, model or session differs, or Scout cannot confirm it, the play
does not run. Scout never uses another agent, model or session in its place.

### Role

Scout looks for `.agents/<role>/instructions.md` in the play's folder, then in
each folder above it. It reads that one file as text and puts it at the top of
the brief. It does not read or run anything beside it.

### Inputs

Set an input with `--set <name>=<value>`. `{{name}}` in the body is replaced
with the value.

If the value is the name of a file, the brief gets the file's full path. Scout
records a hash of the file but does not copy it, so each participant reads the
file for itself.

## What a run guarantees

- **The same brief.** Each participant receives identical text.
- **No change after the preview.** `--expect` stops the run if the play, role,
  inputs, input files, project or participants changed.
- **Every answer is required.** If one participant fails, the play is
  incomplete. It shows the answers it has and its Work waits for you.
- **The planned model.** If a session reports a different model, Scout keeps
  the answer but the play is incomplete.
- **Safe retries.** Repeat a run with its `--request-id`. Scout does not send
  the same ask twice. If Scout loses contact while it sends, the participant
  shows as unconfirmed until you retry.

The run is one Work record with one ask for each participant. The record keeps
the play's text, the brief, the inputs, the hashes and the resolved
participants.

Separate sessions do not prove independent thinking. Scout does not tell a
participant who else was asked. Participants can still share files, earlier
knowledge and access to Scout. Words in the brief can also give the others
away. The preview warns you about a few of them.

## Use the preview in a client

`--dry-run --json` returns `runnable`, and these fields for each participant:

| Field | Meaning |
| --- | --- |
| `available` | Whether Scout can send to the participant now |
| `reason` | Why not. If available, a limit to know about |
| `turn` | `idle`, `busy`, `blocked`, `stopped` or `unknown`. `null` for a fresh session |
| `continuity` | `requested` and `effective`: `continue`, `fresh`, or `null` if unavailable |
| `separateSession` | Whether the participant gets a session of its own |
| `attribution` | Harness, model, transport, host, session and billing |

Base decisions on the first five fields. `attribution` is for display only.
For a fresh session, `available` means that the harness is installed. Scout
confirms the sign-in when the session starts.
