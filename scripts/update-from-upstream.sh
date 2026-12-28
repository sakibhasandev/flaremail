#!/usr/bin/env bash
# Updates a copy of flaremail to the latest flaremail release and pushes the
# update, which Workers Builds then deploys. .github/workflows/update.yml runs
# it in the copy once a day; it also works by hand from a clone of the copy
# (see "Updating" in the README).
#
# A release is a tag such as v1.2.0 on flaremail's repository; pre-releases
# such as v1.2.0-rc.1 are skipped. Copies follow releases rather than the main
# branch, so a change reaches them only once it is released on purpose.
#
# The copy the Deploy to Cloudflare button makes is not a fork: it has none of
# flaremail's history, so `git pull` cannot merge the two. This script finds
# the flaremail commit the copy last took instead: the one recorded in the
# last update's Flaremail-Upstream trailer, the merge base if the histories
# are shared, or, on a button copy's first update, the flaremail commit whose
# files differ least from the copy's first commit. It then merges flaremail's
# changes since that commit with the copy's own, such as resource IDs the
# button wrote into wrangler.jsonc, and pushes the result as one commit on top
# of the copy. If both changed the same lines, it stops and names the files.
#
# In GitHub Actions it leaves .github as the copy has it: GitHub does not let a
# workflow's token change workflow files, and the rest, such as issue forms, is
# for flaremail's own repository. Lines that both changed there do not stop the
# update either, since flaremail's side of them is not taken. The button leaves
# .github out of its copy, so run from a clone of a GitHub copy that has never
# had .github/workflows/update.yml, it adds the workflow. A clone also takes
# flaremail's changes to .github, except to files the copy does not have.
#
# scripts/update-from-upstream.test.mjs tests it.
#
# Environment:
#   UPSTREAM_URL     flaremail's repository.
#   UPSTREAM_REF     what to update to: the newest release by default, or a
#                    tag or branch, such as refs/tags/v1.2.0 or main.
#   UPSTREAM_BRANCH  flaremail's main branch (main by default). It is fetched
#                    only to find the flaremail commits that earlier updates
#                    took, never merged.
#   BRANCH           the branch to update (the checked-out branch by default).

set -euo pipefail

UPSTREAM_URL=${UPSTREAM_URL:-https://github.com/sakibhasandev/flaremail.git}
UPSTREAM_BRANCH=${UPSTREAM_BRANCH:-main}
UPSTREAM_REF=${UPSTREAM_REF:-}
TRAILER=Flaremail-Upstream

in_actions() { [ "${GITHUB_ACTIONS:-}" = true ]; }

# say <notice|warning|error> <message>: an annotation in GitHub Actions.
say() {
  if in_actions; then echo "::$1::$2"; else echo "$2"; fi
}

short() { git rev-parse --short=12 "$1"; }

BRANCH=${BRANCH:-$(git symbolic-ref --short -q HEAD || true)}
if [ -z "$BRANCH" ]; then
  say error "Check out the branch to update first."
  exit 1
fi

git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "$UPSTREAM_URL"
git fetch --quiet --no-tags upstream "+refs/heads/$UPSTREAM_BRANCH:refs/remotes/upstream/$UPSTREAM_BRANCH"

if [ -z "$UPSTREAM_REF" ]; then
  tag=$(git ls-remote --tags --refs --sort=-v:refname upstream 'v*' |
    sed 's#.*refs/tags/##' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n1 || true)
  if [ -z "$tag" ]; then
    say notice "flaremail has no release yet, so there is nothing to update to."
    exit 0
  fi
  UPSTREAM_REF=refs/tags/$tag
fi
git fetch --quiet --no-tags upstream "$UPSTREAM_REF"
theirs=$(git rev-parse 'FETCH_HEAD^{commit}')
name=${UPSTREAM_REF#refs/tags/}
name=${name#refs/heads/}
label="$name ($(short "$theirs"))"

# The Deploy to Cloudflare button leaves .github out of the copy it makes, so
# a button copy starts without the workflow that updates it. Commit flaremail's
# workflow first, so the merge below keeps it and the update pushes it. A copy
# that had the workflow and removed it is left as it is. A workflow's token
# cannot add workflow files, so this runs only from a clone.
workflow=.github/workflows/update.yml
added=
case $(git config --get remote.origin.url || true) in
  *github.com[:/]*) on_github=true ;;
  *) on_github= ;;
esac
if ! in_actions && [ -n "$on_github" ] &&
  [ -z "$(git log -n1 --format=%H HEAD -- "$workflow")" ] &&
  blob=$(git rev-parse -q --verify "$theirs:$workflow"); then
  tmp=$(mktemp -d)
  GIT_INDEX_FILE=$tmp/index git read-tree HEAD
  GIT_INDEX_FILE=$tmp/index git update-index --add --cacheinfo "100644,$blob,$workflow"
  tree=$(GIT_INDEX_FILE=$tmp/index git write-tree)
  rm -rf "$tmp"
  added=$(git commit-tree "$tree" -p HEAD \
    -m "Add the Update flaremail workflow" \
    -m "It keeps this copy up to date with flaremail's releases. The Deploy to Cloudflare button left it out.")
  git merge --ff-only --quiet "$added"
  say notice "Added $workflow, which keeps this copy up to date. The Deploy button leaves it out."
fi

# up_to_date: ends the run when the copy already has the release, pushing the
# workflow if it was just added.
up_to_date() {
  if [ -n "$added" ]; then
    git push --quiet origin "HEAD:refs/heads/$BRANCH"
  fi
  say notice "Already up to date with flaremail $label."
  exit 0
}

if git merge-base --is-ancestor "$theirs" HEAD; then
  up_to_date
fi

# The flaremail commit the copy last took.
base=
last=$(git log --format="%(trailers:key=$TRAILER,valueonly,separator=)" HEAD |
  grep -m1 -E '^[0-9a-f]{40,64}$' || true)
if [ -n "$last" ] && git cat-file -e "$last^{commit}" 2>/dev/null; then
  base=$last
fi
# Shared history, as in a fork or a copy someone merged by hand: the merge
# base, if it is newer.
if mb=$(git merge-base HEAD "$theirs"); then
  if [ -z "$base" ] || git merge-base --is-ancestor "$base" "$mb"; then
    base=$mb
  fi
fi
# A button copy's first update: the flaremail commit it was made from. The
# button may have changed a few files, such as wrangler.jsonc, so several
# commits can differ from the copy's first commit in as many files: the one
# the copy was made from, and those around it that changed only those files.
# Of these, the one with the fewest changed lines is the closest. If that is a
# tie too, the oldest: starting from a commit that is too new would count its
# change as one the copy already has, and the copy would never get it. Neither
# count includes .github, as the button leaves it out whatever it held.
changed_files() {
  git diff --name-only "$1" "$2" -- ':(top)' ':(top,exclude).github' | wc -l | tr -d ' '
}
changed_lines() {
  git diff --numstat "$1" "$2" -- ':(top)' ':(top,exclude).github' |
    awk '{ n += ($1 ~ /^[0-9]+$/ ? $1 + $2 : 1) } END { print n + 0 }'
}
if [ -z "$base" ]; then
  root=$(git rev-list --max-parents=0 HEAD | tail -n1)
  fewest=
  fewest_lines=
  # Newest first, so a tie goes to the commit looked at last.
  for c in $(git rev-list "$theirs" "refs/remotes/upstream/$UPSTREAM_BRANCH"); do
    n=$(changed_files "$c" "$root")
    if [ -z "$fewest" ] || [ "$n" -lt "$fewest" ]; then
      base=$c
      fewest=$n
      fewest_lines=$(changed_lines "$c" "$root")
    elif [ "$n" -eq "$fewest" ]; then
      lines=$(changed_lines "$c" "$root")
      if [ "$lines" -le "$fewest_lines" ]; then
        base=$c
        fewest_lines=$lines
      fi
    fi
    [ "$n" -eq 0 ] && break
  done
  if [ -z "$base" ] || [ "$fewest" -gt 10 ]; then
    say error "Could not tell which flaremail commit this copy was made from: the closest differs in ${fewest:-all} files. Merge $UPSTREAM_URL by hand."
    exit 1
  fi
  say notice "First update. This copy was made from flaremail $(short "$base") (files changed since: $fewest)."
fi

# The copy already has this release or something newer, such as a main
# branch commit it took before copies followed releases. Merging would undo
# the newer changes.
if git merge-base --is-ancestor "$theirs" "$base"; then
  up_to_date
fi

set +e
merged=$(git merge-tree --write-tree --name-only --merge-base="$base" HEAD "$theirs")
status=$?
set -e
if [ "$status" -gt 1 ]; then
  exit "$status"
fi
tree=${merged%%$'\n'*}
conflicted=
if [ "$status" -eq 1 ]; then
  # Conflicts: the tree's ID, then one conflicted file per line, then a blank
  # line. The tree has the conflicted files with conflict markers in them.
  conflicted=$(printf '%s\n' "$merged" | sed -n '2,/^$/p' | sed '/^$/d')
fi

# as_in_copy <path>: puts a file or folder of $tree back as the copy has it, or
# takes it out if the copy has none.
as_in_copy() {
  tmp=$(mktemp -d)
  export GIT_INDEX_FILE=$tmp/index
  git read-tree "$tree"
  git rm -r -q -f --cached --ignore-unmatch -- ":(top)$1"
  git ls-tree -r --full-tree HEAD -- "$1" | git update-index --index-info
  tree=$(git write-tree)
  unset GIT_INDEX_FILE
  rm -rf "$tmp"
}

if in_actions; then
  # .github stays as the copy has it, so a conflict there changes nothing.
  as_in_copy .github
  conflicted=$(printf '%s\n' "$conflicted" | grep -v '^\.github/' || true)

  ours=$(git rev-parse -q --verify HEAD:.github/workflows/update.yml || true)
  new=$(git rev-parse -q --verify "$theirs:.github/workflows/update.yml" || true)
  if [ -n "$ours" ] && [ "$ours" != "$new" ]; then
    say warning "flaremail's .github/workflows/update.yml differs from this copy's, and a workflow cannot change it. Copy github/workflows/update.yml, which has flaremail's, over it by hand."
  fi
else
  # The button left .github out, so a file there that flaremail has changed
  # since looks like one the copy deleted, which git calls a conflict. The copy
  # goes on without it.
  for file in $(printf '%s\n' "$conflicted" | grep '^\.github/' || true); do
    if ! git cat-file -e "HEAD:$file" 2>/dev/null; then
      as_in_copy "$file"
      conflicted=$(printf '%s\n' "$conflicted" | grep -vxF "$file" || true)
    fi
  done
fi

if [ -n "$conflicted" ]; then
  files=$(printf '%s\n' "$conflicted" | paste -sd ' ' -)
  if in_actions; then
    say error "flaremail and this copy both changed the same lines in: $files. Update by hand instead (see Updating in flaremail's README)."
    exit 1
  fi
  # From a clone, the conflicts are left to resolve.
  git read-tree -u -m HEAD "$tree"
  echo "flaremail and this copy both changed the same lines in: $files."
  echo "The update is in your working tree. In those files, keep what you want between"
  echo "<<<<<<< and >>>>>>> and remove the markers, then run:"
  echo
  echo "  git commit -am 'Update flaremail to $name' -m '$TRAILER: $theirs' && git push"
  echo
  echo "Keep the $TRAILER line: the next update starts from it."
  exit 1
fi

if [ "$tree" = "$(git rev-parse 'HEAD^{tree}')" ]; then
  up_to_date
fi

changes=$(git log -n 50 --format='- %s' "$base..$theirs")
commit=$(git commit-tree "$tree" -p HEAD \
  -m "Update flaremail to $name" \
  -m "${changes:-No new commits.}" \
  -m "$TRAILER: $theirs")
git push --quiet origin "$commit:refs/heads/$BRANCH"
git merge --ff-only --quiet "$commit" 2>/dev/null ||
  echo "Run git pull to bring this clone up to date."
say notice "Updated $BRANCH to flaremail $label. Workers Builds deploys it next."
