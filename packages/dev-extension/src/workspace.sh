#!/bin/bash
# The workspace half of scout dev: worktree new, ls, path, rm, park and
# sweep, winddown, and workspace, for a workspace of checkouts. Bash 3.2
# compatible. src/main.ts embeds this file and runs it; it owns help and the
# version.
#
# Settings come from scout-dev.conf at the workspace root, found by walking
# up from the current folder (or from the main checkout of the worktree you
# are in). sweep and winddown change nothing without --apply.
set -uo pipefail

CONF_NAME=scout-dev.conf
TMP=$(mktemp -d "${TMPDIR:-/tmp}/scout-dev.XXXXXX") || exit 70
trap 'rm -rf "$TMP"' EXIT
NOW=$(date +%s)
OFFLINE=0; JSON=0; APPLY=0; OLDER_THAN=7

die() { echo "dev: $*" >&2; exit 2; }

# ------------------------------------------------------------------- config

# Workspace root: the nearest folder holding scout-dev.conf, from the
# current folder, else from the main checkout of the current repository.
find_root() {
  local d start
  for start in "$PWD" "$(main_checkout . 2>/dev/null)"; do
    [ -n "$start" ] || continue
    d=$(cd -P "$start" && pwd -P)
    while :; do
      [ -f "$d/$CONF_NAME" ] && { echo "$d"; return 0; }
      [ "$d" = / ] && break
      d=$(dirname "$d")
    done
  done
  return 1
}

conf() {             # $1 key, $2 default
  local v=""
  [ -n "$ROOT" ] && v=$(sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p" "$ROOT/$CONF_NAME" | tail -1)
  v="${v:-$2}"; case "$v" in "~"|"~/"*) v="$HOME${v#\~}" ;; esac
  echo "$v"
}

conf_all() {         # every value of a repeatable key, one per line
  [ -n "$ROOT" ] || return 0
  sed -nE "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p" "$ROOT/$CONF_NAME"
}

load_config() {
  ROOT=$(find_root) || ROOT=""
  if [ -n "$ROOT" ]; then
    WTROOT=$(conf worktrees "$ROOT-worktrees")
    case "$WTROOT" in /*) ;; *) WTROOT="$ROOT/$WTROOT" ;; esac
    LINKS=$(conf links "")
    RESERVED=$(conf reserved "$LINKS")
    PRIVATE_NAMES=$(conf private-names "")
    NOTES=$(conf notes "")
    [ -z "$NOTES" ] || case "$NOTES" in /*) ;; *) NOTES="$ROOT/$NOTES" ;; esac
  else
    WTROOT=""; LINKS=""; RESERVED=""; PRIVATE_NAMES=""; NOTES=""
  fi
}

need_root() { [ -n "$ROOT" ] || die "no $CONF_NAME here or above; create one at the workspace root (see scout dev --help)"; }

# ---------------------------------------------------------------- git helpers

default_branch() {   # $1 = any checkout of the repository
  local b
  if b=$(git -C "$1" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null); then echo "${b#origin/}"; return; fi
  for b in main master dev; do
    git -C "$1" show-ref --verify --quiet "refs/remotes/origin/$b" && { echo "$b"; return; }
  done
  echo main
}

main_checkout() {    # the repository's main worktree, from any of its worktrees
  local common; common=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
  (cd -P "$common/.." && pwd -P)
}

repo_dir() { [ -e "$ROOT/$1/.git" ] && [ ! -L "$ROOT/$1" ] || die "no repository named '$1' in $ROOT"; echo "$ROOT/$1"; }
workspace_repos() {  # every repository directly inside the root; links are someone else's
  local d; for d in "$ROOT"/*/; do d="${d%/}"; [ -L "$d" ] && continue; [ -e "$d/.git" ] && echo "$d"; done
}
slug() { echo "$1" | tr '/' '-'; }
wt_path() { echo "$WTROOT/$1/$(slug "$2")"; }

github_slug() {
  git -C "$1" remote get-url origin 2>/dev/null \
    | sed -nE 's#^(git@github\.com:|ssh://git@github\.com/|https://github\.com/)([^/]+/[^/]+)$#\2#p' | sed 's/\.git$//'
}

# public | private. Anything we cannot prove private is treated as public.
repo_visibility() {
  local url key vis slug
  url=$(git -C "$1" remote get-url origin 2>/dev/null) || { echo public; return; }
  key="$TMP/vis-$(printf '%s' "$url" | cksum | cut -d' ' -f1)"
  [ -f "$key" ] && { cat "$key"; return; }
  vis=public; slug=$(github_slug "$1")
  if [ -n "$slug" ] && [ "$OFFLINE" = 0 ] && command -v gh >/dev/null 2>&1; then
    [ "$(gh repo view "$slug" --json isPrivate -q .isPrivate 2>/dev/null)" = true ] && vis=private
  fi
  echo "$vis" > "$key"; echo "$vis"
}

mtime() { stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null || echo 0; }

# Latest of: HEAD's reflog, HEAD's commit, and the newest changed file.
last_activity() {
  local wt="$1" t best=0 n=0 entry
  t=$(git -C "$wt" log -g -1 --format=%ct HEAD 2>/dev/null); [ -n "$t" ] && [ "$t" -gt "$best" ] && best=$t
  t=$(git -C "$wt" log -1 --format=%ct HEAD 2>/dev/null); [ -n "$t" ] && [ "$t" -gt "$best" ] && best=$t
  while IFS= read -r -d '' entry; do
    n=$((n + 1)); [ "$n" -gt 500 ] && break
    t=$(mtime "$wt/${entry:3}"); [ "$t" -gt "$best" ] && best=$t
  done < <(git -C "$wt" status --porcelain -z --no-renames -uall 2>/dev/null)
  echo "$best"
}
idle_days() { echo $(( (NOW - $(last_activity "$1")) / 86400 )); }

is_dirty() { [ -n "$(git -C "$1" status --porcelain 2>/dev/null | head -1)" ]; }
unpushed_count() { git -C "$1" rev-list --count "$2" --not --remotes=origin 2>/dev/null || echo 0; }

# Merged: the branch's PR merged (squash included), or the branch is an
# ancestor of the base AND carried work (its own commits, or a pushed copy).
is_merged() {        # $1 checkout, $2 branch, $3 base ref
  local slug n
  if git -C "$1" merge-base --is-ancestor "refs/heads/$2" "$3" 2>/dev/null; then
    git -C "$1" show-ref --verify --quiet "refs/remotes/origin/$2" && return 0
    git -C "$1" reflog show --format=%gs "refs/heads/$2" 2>/dev/null | grep -qE '^(commit|merge|rebase|cherry-pick)' && return 0
  fi
  [ "$OFFLINE" = 1 ] && return 1
  slug=$(github_slug "$1"); [ -n "$slug" ] && command -v gh >/dev/null 2>&1 || return 1
  n=$(gh pr list -R "$slug" --head "$2" --state merged --json number -q length 2>/dev/null)
  [ -n "$n" ] && [ "$n" -gt 0 ]
}

# Delete a local branch only when nothing is lost: its tip is in the base, or
# is exactly what origin holds under the same name.
drop_branch_if_safe() {   # $1 checkout, $2 branch, $3 base ref
  local tip; tip=$(git -C "$1" rev-parse --verify --quiet "refs/heads/$2") || return 0
  if git -C "$1" merge-base --is-ancestor "$tip" "$3" 2>/dev/null \
     || [ "$tip" = "$(git -C "$1" rev-parse --verify --quiet "refs/remotes/origin/$2")" ] \
     || [ "$tip" = "$(git -C "$1" ls-remote origin "refs/heads/$2" 2>/dev/null | cut -f1)" ]; then
    git -C "$1" branch --quiet -D "$2" >/dev/null 2>&1 && return 0
  fi
  return 1
}

# Every process's working directory, once: pid, command, path.
load_cwds() {
  [ -f "$TMP/cwds" ] && return
  lsof -nP -d cwd -Fpcn 2>/dev/null \
    | awk '/^p/{p=substr($0,2)} /^c/{c=substr($0,2)} /^n/{print p "\t" c "\t" substr($0,2)}' > "$TMP/cwds"
}
held_by() {          # processes whose cwd is inside $1, excluding this command's own
  load_cwds
  awk -F'\t' -v w="$(cd -P "$1" && pwd -P)" -v skip="$$ $PPID ${SCOUT_DEV_CALLERS:-}" \
    'index(" " skip " ", " " $1 " ") == 0 && ($3 == w || index($3, w "/") == 1) {print $2 "(" $1 ")"}' "$TMP/cwds" \
    | sort -u | tr '\n' ' ' | sed 's/ $//'
}

# ------------------------------------------------------------- the push guard

deny_patterns() {
  local h n b='(^|[^A-Za-z0-9.-])' e='([^A-Za-z0-9-]|$)'
  printf '%s\n' '/Users/[A-Za-z0-9._-]+' '/home/[A-Za-z0-9._-]+/'
  for n in $PRIVATE_NAMES; do printf '%s\n' "$n"; done
  { hostname -s 2>/dev/null; scutil --get LocalHostName 2>/dev/null
    scout hosts --json 2>/dev/null | sed -nE 's/^ *"(host|nodeName)": "([^"]+)".*/\2/p'
  } | sed 's/\.local$//' | grep -E '^[A-Za-z0-9-]{3,}$' | sort -u | while IFS= read -r h; do
    printf '%s%s%s\n' "$b" "$h" "$e"
  done
  [ -n "$ROOT" ] && sed -nE 's/^[[:space:]]*deny[[:space:]]*=[[:space:]]*(.*[^[:space:]])[[:space:]]*$/\1/p' "$ROOT/$CONF_NAME"
  return 0
}

# Fails, leaving the offending lines in $TMP/hits, when pushing $2 (plus the
# uncommitted changes) from $1 to a repository that is not provably private
# would publish a local path, a host name, a private name or a deny pattern.
# Never touches the real index.
guard() {
  local wt="$1" ref="$2" idx gd
  [ "$(repo_visibility "$wt")" = private ] && return 0
  [ -f "$TMP/patterns" ] || deny_patterns > "$TMP/patterns"
  gd=$(git -C "$wt" rev-parse --absolute-git-dir)
  idx="$TMP/index.$$"; cp "$gd/index" "$idx" 2>/dev/null || rm -f "$idx"
  {
    git -C "$wt" log --format='%B' "$ref" --not --remotes=origin 2>/dev/null
    git -C "$wt" log -p --no-color --format= "$ref" --not --remotes=origin 2>/dev/null
    GIT_INDEX_FILE="$idx" git -C "$wt" add -A 2>/dev/null
    GIT_INDEX_FILE="$idx" git -C "$wt" diff --cached --no-color HEAD 2>/dev/null
  } | grep -E '^(\+[^+]|diff --git|[^-+@ ])' | grep -nE -f "$TMP/patterns" | cut -c1-160 | head -5 > "$TMP/hits"
  rm -f "$idx"
  [ ! -s "$TMP/hits" ]
}

commit_all() {       # $1 worktree, $2 subject. Plain subject, no trailers, no hooks.
  git -C "$1" add -A && git -C "$1" commit --quiet --no-verify -m "$2"
}

resume_line() {      # $1 worktree path, $2 branch
  local main; main=$(main_checkout "$1")
  if [ -n "$ROOT" ] && [ "$(dirname "$main")" = "$ROOT" ]; then
    echo "resume: scout dev worktree new $(basename "$main") $2"
  else
    echo "resume: git -C $main fetch origin $2 && git -C $main worktree add $1 $2"
  fi
}

# ------------------------------------------------------- new, ls, path, rm

link_siblings() {    # ../<link> resolves from a worktree as from a checkout
  local s
  for s in $LINKS; do
    [ -e "$ROOT/$s" ] || continue
    [ -e "$1/$s" ] || [ -L "$1/$s" ] || ln -s "$ROOT/$s" "$1/$s"
  done
}

cmd_new() {
  need_root; [ $# -ge 2 ] && [ $# -le 3 ] || die "usage: scout dev worktree new <repo> <branch> [<base>]"
  local repo branch="$2" dest base r
  repo=$(repo_dir "$1"); dest=$(wt_path "$1" "$2")
  for r in $RESERVED; do [ "$(slug "$branch")" = "$r" ] && die "branch '$branch' would collide with the ../$r link"; done
  if [ -d "$dest" ]; then echo "$dest"; return; fi
  git -C "$repo" fetch --quiet origin || echo "dev: fetch failed; using what is local" >&2
  base="${3:-origin/$(default_branch "$repo")}"
  mkdir -p "$(dirname "$dest")"; link_siblings "$(dirname "$dest")"
  if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then
    git -C "$repo" worktree add --quiet "$dest" "$branch" || exit 1
  elif [ -z "${3:-}" ] && git -C "$repo" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
    git -C "$repo" worktree add --quiet --track "$dest" -b "$branch" "origin/$branch" || exit 1   # resume a pushed branch
  else
    git -C "$repo" worktree add --quiet --no-track "$dest" -b "$branch" "$base" || exit 1
  fi
  echo "$dest"
}

cmd_ls() {
  need_root
  local repo name line path branch n state
  workspace_repos | while IFS= read -r repo; do
    name=$(basename "$repo")
    [ $# -ge 1 ] && [ "$1" != "$name" ] && continue
    n=0; path=""; branch=""
    { git -C "$repo" worktree list --porcelain; echo; } | while IFS= read -r line; do
      case "$line" in
        "worktree "*) path="${line#worktree }"; branch=""; n=$((n + 1)) ;;
        "branch refs/heads/"*) branch="${line#branch refs/heads/}" ;;
        detached) branch="(detached)" ;;
        "")
          if [ -n "$path" ] && [ "$n" -gt 1 ]; then
            if [ ! -d "$path" ]; then state=missing
            elif is_dirty "$path"; then state="dirty $(idle_days "$path")d"
            else state="clean $(idle_days "$path")d"; fi
            printf '%-18s %-38s %-10s %s\n' "$name" "$branch" "$state" "$path"
          fi
          path="" ;;
      esac
    done
  done
  return 0
}

cmd_path() {
  need_root; [ $# -eq 2 ] || die "usage: scout dev worktree path <repo> <branch>"
  repo_dir "$1" >/dev/null; wt_path "$1" "$2"
}

cmd_rm() {
  need_root; [ $# -eq 2 ] || die "usage: scout dev worktree rm <repo> <branch>"
  local repo branch="$2" dest base held
  repo=$(repo_dir "$1"); dest=$(wt_path "$1" "$2")
  [ -d "$dest" ] || die "no worktree at $dest"
  [ -z "$(git -C "$dest" status --porcelain)" ] || die "$dest has uncommitted changes; run scout dev worktree park first"
  held=$(held_by "$dest"); [ -z "$held" ] || die "$dest is in use by $held"
  git -C "$repo" worktree remove "$dest" || exit 1
  git -C "$repo" fetch --quiet origin 2>/dev/null
  base="origin/$(default_branch "$repo")"
  if git -C "$repo" merge-base --is-ancestor "refs/heads/$branch" "$base" 2>/dev/null && drop_branch_if_safe "$repo" "$branch" "$base"; then
    echo "removed $dest and branch $branch (merged into $base)"
  else
    echo "removed $dest; kept branch $branch (not merged into $base)"
  fi
}

# --------------------------------------------------------------------- park

cmd_park() {
  local wt="" subject="" push=1 branch def
  while [ $# -gt 0 ]; do
    case "$1" in
      -m|--message) [ $# -ge 2 ] || die "--message needs a subject"; subject="$2"; shift ;;
      --no-push) push=0 ;;
      -*) die "unknown option for park: $1" ;;
      *) [ -z "$wt" ] || die "park takes one worktree"; wt="$1" ;;
    esac; shift
  done
  wt=$(git -C "${wt:-.}" rev-parse --show-toplevel 2>/dev/null) || die "not inside a git worktree: ${wt:-.}"
  branch=$(git -C "$wt" symbolic-ref --quiet --short HEAD) || die "$wt has a detached HEAD; create a branch first"
  def=$(default_branch "$wt")
  [ "$branch" != "$def" ] || die "$wt is on $def; park works on topic branches only"
  [ -n "$subject" ] || subject="Park unfinished work on $branch"
  if [ "$push" = 1 ] && ! guard "$wt" HEAD; then
    echo "refused: $branch would publish to a repository that is not provably private:" >&2
    sed 's/^/  /' "$TMP/hits" >&2; exit 1
  fi
  if is_dirty "$wt"; then
    commit_all "$wt" "$subject" || die "commit failed in $wt"
    echo "committed: $(git -C "$wt" log -1 --format='%h %s')"
  else
    echo "clean: nothing to commit on $branch"
  fi
  if [ "$push" = 1 ]; then
    git -C "$wt" push --quiet -u origin "$branch" || die "push of $branch failed"
    echo "pushed: origin/$branch"
  fi
  resume_line "$wt" "$branch"
}

# -------------------------------------------------------------------- sweep

json_str() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

report() {           # action repo branch path reason
  printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" >> "$TMP/rows"
  if [ "$JSON" = 1 ]; then
    printf '{"kind":"worktree","action":%s,"repo":%s,"branch":%s,"path":%s,"reason":%s,"applied":%s}\n' \
      "$(json_str "$1")" "$(json_str "$2")" "$(json_str "$3")" "$(json_str "$4")" "$(json_str "$5")" \
      "$([ "$APPLY" = 1 ] && echo true || echo false)"
  else
    printf '  %-12s %-36s %s\n' "$1" "${3:-(detached)}" "$4"; [ -n "$5" ] && printf '  %-12s   %s\n' "" "$5"
  fi
  return 0
}

push_ref() {         # $1 worktree, $2 local ref, $3 remote branch
  git -C "$1" push --quiet origin "$2:refs/heads/$3" 2>"$TMP/pusherr" || { cat "$TMP/pusherr" >&2; return 1; }
}

sweep_worktree() {   # $1 main checkout, $2 worktree path, $3 branch ('' when detached), $4 locked(0/1)
  local main="$1" wt="$2" branch="$3" repo base held age dirty merged=0 unpushed act reason target=""
  repo=$(basename "$main"); base="origin/$(default_branch "$main")"
  [ -d "$wt" ] || { report skip-missing "$repo" "$branch" "$wt" "folder is gone; git worktree prune clears it"; return; }
  [ "$4" = 1 ] && { report skip-locked "$repo" "$branch" "$wt" "worktree is locked"; return; }
  held=$(held_by "$wt")
  [ -n "$held" ] && { report skip-held "$repo" "$branch" "$wt" "in use by $held"; return; }
  age=$(idle_days "$wt")
  [ "$age" -lt "$OLDER_THAN" ] && { report skip-recent "$repo" "$branch" "$wt" "active ${age}d ago"; return; }
  dirty=0; is_dirty "$wt" && dirty=1

  if [ -z "$branch" ]; then                                    # detached HEAD
    if [ "$dirty" = 0 ] && [ "$(unpushed_count "$wt" HEAD)" = 0 ]; then
      act=remove; reason="detached, clean, every commit on origin"
    else target="saved/$repo-$(basename "$wt")"; act=save; reason="detached; work goes to $target"; fi
  else
    is_merged "$main" "$branch" "$base" && merged=1
    unpushed=$(unpushed_count "$wt" "refs/heads/$branch")
    if [ "$dirty" = 1 ] && [ "$merged" = 1 ]; then
      act=leftover; target="leftover/$branch"; reason="merged; uncommitted edits go to $target"
    elif [ "$dirty" = 1 ]; then
      act=park; target="$branch"; reason="unmerged; edits committed and pushed to $branch"
    elif [ "$unpushed" -gt 0 ] && [ "$merged" = 1 ]; then
      act=leftover; target="leftover/$branch"; reason="merged; $unpushed later commit(s) go to $target"
    elif [ "$unpushed" -gt 0 ]; then
      act=push; target="$branch"; reason="$unpushed unpushed commit(s)"
    else
      act=remove; reason="clean and on origin$([ "$merged" = 1 ] && echo ', merged')"
    fi
  fi
  reason="idle ${age}d; $reason"

  if [ "$act" != remove ] && ! guard "$wt" HEAD; then
    report refuse "$repo" "$branch" "$wt" "not provably private; would publish: $(head -1 "$TMP/hits")"; return
  fi
  if [ "$APPLY" = 0 ]; then report "$act" "$repo" "$branch" "$wt" "$reason"; return; fi

  case "$act" in
    save|leftover)
      if [ "$dirty" = 1 ]; then
        git -C "$wt" switch --quiet -c "$target" || { report failed "$repo" "$branch" "$wt" "could not create $target"; return; }
        commit_all "$wt" "$([ "$act" = save ] && echo "Save work left on a detached worktree" || echo "Save uncommitted edits left on $branch after it merged")" \
          || { report failed "$repo" "$target" "$wt" "commit failed; worktree kept"; return; }
      fi
      push_ref "$wt" HEAD "$target" || { report failed "$repo" "$target" "$wt" "push failed; worktree kept"; return; } ;;
    park)
      commit_all "$wt" "Park unfinished work on $branch" || { report failed "$repo" "$branch" "$wt" "commit failed; worktree kept"; return; }
      push_ref "$wt" HEAD "$branch" || { report failed "$repo" "$branch" "$wt" "push failed; worktree kept"; return; } ;;
    push)
      push_ref "$wt" HEAD "$branch" || { report failed "$repo" "$branch" "$wt" "push failed; worktree kept"; return; } ;;
  esac
  git -C "$main" worktree remove "$wt" 2>"$TMP/rmerr" || { cat "$TMP/rmerr" >&2; report failed "$repo" "$branch" "$wt" "work is on origin, but git worktree remove failed"; return; }
  [ -n "$target" ] && [ "$target" != "$branch" ] && drop_branch_if_safe "$main" "$target" "$base"
  [ -n "$branch" ] && [ "$merged" = 1 ] && drop_branch_if_safe "$main" "$branch" "$base"
  report "$act" "$repo" "$branch" "$wt" "$reason"
}

list_old_remote_branches() {   # $1 main checkout
  local main="$1" def b t d
  def=$(default_branch "$main")
  git -C "$main" for-each-ref --format='%(refname:lstrip=3) %(committerdate:unix)' refs/remotes/origin \
  | while read -r b t; do
      case "$b" in HEAD|"$def") continue ;; esac
      d=$(( (NOW - t) / 86400 )); [ "$d" -ge "$OLDER_THAN" ] || continue
      git -C "$main" merge-base --is-ancestor "refs/remotes/origin/$b" "refs/remotes/origin/$def" 2>/dev/null || continue
      if [ "$JSON" = 1 ]; then
        printf '{"kind":"remote-branch","repo":%s,"branch":%s,"idleDays":%s,"delete":%s}\n' \
          "$(json_str "$(basename "$main")")" "$(json_str "$b")" "$d" "$(json_str "git -C $main push origin --delete $b")"
      else
        printf '  git -C %s push origin --delete %s   # merged, idle %sd\n' "$main" "$b" "$d"
      fi
    done
}

parse_sweep_flags() {   # sets OLDER_THAN APPLY JSON OFFLINE FETCH REPOS ASK
  FETCH=1; REPOS=""; ASK=0
  [ "${SCOUT_OUTPUT:-}" = json ] && JSON=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --older-than) [ $# -ge 2 ] && [[ "$2" =~ ^[0-9]+$ ]] || die "--older-than needs a whole number of days"; OLDER_THAN="$2"; shift ;;
      --older-than=*) OLDER_THAN="${1#*=}"; [[ "$OLDER_THAN" =~ ^[0-9]+$ ]] || die "--older-than needs a whole number of days" ;;
      --repo) [ $# -ge 2 ] || die "--repo needs a checkout"; REPOS="$REPOS$2"$'\n'; shift ;;
      --apply) APPLY=1 ;;
      --ask) ASK=1 ;;
      --no-fetch) FETCH=0 ;;
      --offline) OFFLINE=1; FETCH=0 ;;
      --json) JSON=1 ;;
      *) die "unknown option: $1" ;;
    esac; shift
  done
  if [ -z "$REPOS" ]; then
    if [ -n "$ROOT" ]; then REPOS=$(workspace_repos)$'\n'
    elif REPOS=$(main_checkout .); then REPOS="$REPOS"$'\n'
    else die "no $CONF_NAME and no repository here; pass --repo <checkout>"; fi
  fi
}

run_sweep() {
  local r main path branch locked line n
  load_cwds
  [ "$JSON" = 1 ] || echo "$([ "$APPLY" = 1 ] && echo Sweep || echo 'Dry run (pass --apply to act)'): worktrees idle ${OLDER_THAN}+ days"
  printf '%s' "$REPOS" | while IFS= read -r r; do
    [ -n "$r" ] || continue
    main=$(main_checkout "$r") || { echo "dev: not a git repository: $r" >&2; continue; }
    [ "$FETCH" = 1 ] && git -C "$main" fetch --quiet --prune origin 2>/dev/null
    [ "$JSON" = 1 ] || echo "$(basename "$main") ($main)"
    path=""; branch=""; locked=0; n=0
    { git -C "$main" worktree list --porcelain; echo; } | while IFS= read -r line; do
      case "$line" in
        "worktree "*) path="${line#worktree }"; branch=""; locked=0; n=$((n + 1)) ;;
        "branch refs/heads/"*) branch="${line#branch refs/heads/}" ;;
        locked*) locked=1 ;;
        "")
          # The first entry is the main checkout.
          if [ -n "$path" ] && [ "$n" -gt 1 ]; then sweep_worktree "$main" "$path" "$branch" "$locked" < /dev/null; fi
          path="" ;;
      esac
    done
    [ "$JSON" = 1 ] || echo "  remote branches merged and idle ${OLDER_THAN}+ days (listed, never deleted):"
    list_old_remote_branches "$main"
  done
}

cmd_sweep() { parse_sweep_flags "$@"; [ "$ASK" = 0 ] || die "--ask belongs to winddown"; run_sweep; }

# ----------------------------------------------------------------- winddown

# Sessions the runtime sees as active whose folder is a topic worktree:
# harness <TAB> cwd <TAB> title.
active_owners() {
  command -v python3 >/dev/null 2>&1 || { echo "dev: python3 is needed to read scout radar; skipping owners" >&2; return 0; }
  scout radar --active --limit 100 --json 2>/dev/null | python3 -I -c '
import json, sys
try: data = json.load(sys.stdin)
except Exception: sys.exit(0)
for s in data.get("sessions", []):
    cwd = s.get("cwd") or ""
    if cwd: print("\t".join([s.get("identity", {}).get("harness", ""), cwd, (s.get("title") or "").replace("\t", " ")]))
'
}

cmd_winddown() {
  need_root; parse_sweep_flags "$@"
  local h cwd title wt asked=0 r stamp
  JSON=0
  # 1. Owners: active sessions inside a topic worktree.
  for r in $(printf '%s' "$REPOS"); do git -C "$r" worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2; done > "$TMP/worktrees"
  echo "1. Active sessions in workspace worktrees (scout radar --active):"
  active_owners | while IFS="$(printf '\t')" read -r h cwd title; do
    wt=$(awk -v c="$cwd" 'c == $0 || index(c, $0 "/") == 1' "$TMP/worktrees" | head -1)
    [ -n "$wt" ] || continue
    printf '%s\t%s\t%s\n' "$h" "$wt" "$title" >> "$TMP/owners"
    echo "   $h in $wt: $title"
  done
  [ -s "$TMP/owners" ] || echo "   none"

  # 2. Ask each owner to park. Sends only with --ask.
  if [ -s "$TMP/owners" ]; then
    echo "2. Ask owners to park$([ "$ASK" = 1 ] || echo ' (preview; pass --ask to send)'):"
    while IFS="$(printf '\t')" read -r h wt title; do
      msg="Workspace wind-down: please commit and push your work in $wt, or run \`scout dev worktree park\` there, then end your session so the sweep can remove the worktree. Reply with the branch and its state."
      if [ "$ASK" = 1 ]; then
        echo "   asking $h in $wt"
        scout ask --project "$wt" --harness "$h" --because "workspace wind-down" "$msg" < /dev/null 2>&1 | sed 's/^/     /'
      else
        echo "   scout ask --project $wt --harness $h --because \"workspace wind-down\" \"$msg\""
      fi
    done < "$TMP/owners"
    echo "   Run winddown again once they answer: held worktrees are skipped until their sessions end."
  fi

  # 3. Sweep the workspace worktrees, then the agent worktrees with the
  #    built-in scout worktree gc.
  echo "3. Sweep:"
  run_sweep | sed 's/^/   /'
  for r in $(printf '%s' "$REPOS"); do
    [ -d "$r/.scout-worktrees" ] || continue
    echo "   agent worktrees: scout worktree gc --project $r$([ "$APPLY" = 1 ] || echo ' --dry-run')"
    if [ "$APPLY" = 1 ]; then scout worktree gc --project "$r" < /dev/null; else scout worktree gc --project "$r" --dry-run < /dev/null; fi 2>&1 | sed 's/^/     /'
  done

  # 4. Record what was parked, pushed, saved, refused or held.
  [ -n "$NOTES" ] || { echo "4. No notes file set (notes = … in $CONF_NAME); nothing recorded."; return; }
  awk -F'\t' '$1 ~ /^(park|push|leftover|save|refuse|skip-held|failed)$/' "$TMP/rows" 2>/dev/null > "$TMP/notable"
  if [ "$APPLY" = 0 ]; then echo "4. With --apply, $(wc -l < "$TMP/notable" | tr -d ' ') row(s) would be added to $NOTES."; return; fi
  stamp=$(date '+%Y-%m-%d %H:%M')
  {
    printf '\n## Wind-down %s (idle %s+ days)\n\n' "$stamp" "$OLDER_THAN"
    if [ -s "$TMP/notable" ]; then
      printf '| Repo | Branch | Action | Note |\n| --- | --- | --- | --- |\n'
      awk -F'\t' '{b = ($3 == "" ? "(detached)" : $3); printf "| %s | %s | %s | %s |\n", $2, b, $1, $5}' "$TMP/notable"
    else
      printf 'Nothing to record: every swept worktree was clean and on origin.\n'
    fi
    if [ -s "$TMP/owners" ]; then
      printf '\n%s owners %s:\n' "$(wc -l < "$TMP/owners" | tr -d ' ')" "$([ "$ASK" = 1 ] && echo 'asked to park' || echo 'still active, not asked')"
      awk -F'\t' '{printf "- %s in %s: %s\n", $1, $2, $3}' "$TMP/owners"
    fi
  } >> "$NOTES"
  echo "4. Recorded $(wc -l < "$TMP/notable" | tr -d ' ') row(s) in $NOTES."
}

# ---------------------------------------------------------------- workspace

# Set up or roll over the workspace from its settings: clone missing
# repositories, link native siblings, prepare the worktree root, and write a
# starting AGENTS.md. A dry run unless --apply; it never replaces or deletes.
cmd_workspace() {
  need_root
  while [ $# -gt 0 ]; do
    case "$1" in
      --apply) APPLY=1 ;;
      *) die "usage: scout dev workspace [--apply]" ;;
    esac; shift
  done
  local name url path target n=0 plan=0
  step() {           # $1 label, then the command to run with --apply
    local label="$1"; shift
    plan=$((plan + 1))
    if [ "$APPLY" = 1 ]; then
      if "$@" < /dev/null; then echo "  done     $label"; else echo "  failed   $label"; fi
    else
      echo "  would    $label"
    fi
  }
  echo "Workspace $ROOT$([ "$APPLY" = 1 ] || echo ' (dry run; pass --apply to act)')"
  echo "Repositories:"
  while read -r name url; do
    [ -n "$name" ] || continue; n=$((n + 1))
    if [ -e "$ROOT/$name/.git" ]; then echo "  ok       $name"
    elif [ -e "$ROOT/$name" ] || [ -L "$ROOT/$name" ]; then echo "  blocked  $name: $ROOT/$name exists and is not a checkout"
    elif [ -z "$url" ]; then echo "  blocked  $name: no clone URL in $CONF_NAME"
    else step "clone $name from $url" git clone --quiet "$url" "$ROOT/$name"; fi
  done <<EOF_REPOS
$(conf_all repo)
EOF_REPOS
  [ "$n" -gt 0 ] || echo "  none listed (add 'repo = <folder> <clone URL>' lines to $CONF_NAME)"
  echo "Siblings:"
  n=0
  while read -r name path; do
    [ -n "$name" ] || continue; n=$((n + 1))
    case "$path" in "~"|"~/"*) path="$HOME${path#\~}" ;; esac
    if [ -L "$ROOT/$name" ]; then
      target=$(readlink "$ROOT/$name")
      if [ "$target" = "$path" ]; then echo "  ok       $name -> $path"; else echo "  differs  $name -> $target (settings say $path; left alone)"; fi
    elif [ -e "$ROOT/$name" ]; then echo "  blocked  $name: $ROOT/$name exists and is not a link"
    elif [ ! -d "$path" ]; then echo "  missing  $name: $path is not a folder on this machine"
    else step "link $name -> $path" ln -s "$path" "$ROOT/$name"; fi
  done <<EOF_SIBLINGS
$(conf_all sibling)
EOF_SIBLINGS
  [ "$n" -gt 0 ] || echo "  none listed"
  echo "Worktree root:"
  if [ -d "$WTROOT" ]; then echo "  ok       $WTROOT"; else step "create $WTROOT" mkdir -p "$WTROOT"; fi
  echo "AGENTS.md:"
  if [ -e "$ROOT/AGENTS.md" ]; then echo "  kept     $ROOT/AGENTS.md (exists; never replaced)"
  else step "write $ROOT/AGENTS.md" write_agents_md "$ROOT/AGENTS.md"; fi
  [ "$plan" -gt 0 ] || echo "Nothing to do."
  return 0
}

write_agents_md() {  # a starting guide; edit it by hand afterwards
  local name url path
  {
    echo "# $(basename "$ROOT")"
    echo
    echo "This folder holds one checkout per repository. It is not a repository:"
    echo "change into the repository that owns the work and read its \`AGENTS.md\` first."
    echo
    echo "| Folder | Clone URL |"
    echo "| --- | --- |"
    conf_all repo | while read -r name url; do [ -n "$name" ] && echo "| \`$name\` | $url |"; done
    conf_all sibling | while read -r name path; do [ -n "$name" ] && echo "| \`$name\` | link to \`$path\` |"; done
    echo
    echo "## Checkouts and worktrees"
    echo
    echo "- The checkouts here stay on their default branch with a clean tree."
    echo "- Do branch work in a worktree: \`scout dev worktree new <repo> <branch>\`"
    echo "  prints its path under \`$WTROOT\`. \`scout dev worktree ls\` lists them;"
    echo "  \`scout dev worktree rm <repo> <branch>\` removes one after the merge."
    echo "- To stop on a branch, run \`scout dev worktree park\` in it."
    echo "- To wind down, run \`scout dev winddown\` (a dry run until \`--apply\`)."
    echo "- Settings live in \`$CONF_NAME\`."
  } > "$1"
}

# --------------------------------------------------------------------- main

cmd="${1:-}"; [ $# -gt 0 ] && shift
load_config
case "$cmd" in
  new) cmd_new "$@" ;;
  ls) cmd_ls "$@" ;;
  path) cmd_path "$@" ;;
  rm) cmd_rm "$@" ;;
  park) cmd_park "$@" ;;
  sweep) cmd_sweep "$@" ;;
  winddown) cmd_winddown "$@" ;;
  workspace) cmd_workspace "$@" ;;
  *) die "unknown command: $cmd (see scout dev --help)" ;;
esac
