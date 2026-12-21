#!/usr/bin/env bash
# Tests scripts/check-mise.sh against repos written to a temp dir.
set -euo pipefail

# A git hook exports GIT_DIR (and in a linked worktree GIT_INDEX_FILE): left
# set, the git init and git add of the cases below would write the repo's own
# config and index instead of the fixture's (rules/ci/tests.md).
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)
check="$PWD/scripts/check-mise.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failed=0

# good <dir>: a repo that passes, for each case to break in one place.
good() {
    mkdir -p "$1/.github/workflows"
    cat >"$1/mise.toml" <<'EOF'
[tools]
just = "1.59.0"
hk = "2.12.0"
"npm:typescript" = "7.0.2"

[settings]
lockfile = true
lockfile_platforms = ["macos-arm64", "linux-x64", "linux-arm64"]
EOF
    cat >"$1/mise.lock" <<'EOF'
lockfile_version = 4

[[tools.just]]
version = "1.59.0"

[[tools.hk]]
version = "2.12.0"

[[tools."npm:typescript"]]
version = "7.0.2"
EOF
    printf '[tools]\nnode = "26.15.0"\n' >"$1/mise.runtime.toml"
    printf 'lockfile_version = 4\n\n[[tools.node]]\nversion = "26.15.0"\n' >"$1/mise.runtime.lock"
    printf 'env = ["runtime"]\n' >"$1/.miserc.toml"
    printf 'init:\n    mise install --locked\n' >"$1/Justfile"
    printf 'amends "package://github.com/jdx/hk/releases/download/v2.12.0/hk@2.12.0#/Config.pkl"\n' >"$1/hk.pkl"
    cat >"$1/.github/workflows/ci.yml" <<'EOF'
env:
  MISE_EXEC_AUTO_INSTALL: "false"
jobs:
  check:
    steps:
      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785 # v5.2.8
        with:
          version: 2026.11.9
EOF
}

# expect <pass|fail> <name> [command that breaks the repo, run inside it]
expect() {
    local want=$1 name=$2 dir="$tmp/$2" got
    good "$dir"
    if [[ $# -gt 2 ]]; then (cd "$dir" && eval "$3"); fi
    if "$check" "$dir" >/dev/null 2>&1; then got=pass; else got=fail; fi
    if [[ $got == "$want" ]]; then
        echo "ok   $name"
    else
        echo "FAIL $name: wanted $want, got $got"
        failed=1
    fi
}

expect pass good
expect fail no-mise-toml 'rm mise.toml'
expect fail runtime-in-tooling 'printf "%s\n" "[tools]" "go = \"1.27.5\"" "just = \"1.59.0\"" "[settings]" "lockfile = true" "lockfile_platforms = [\"macos-arm64\"]" >mise.toml'
expect fail tool-in-runtime 'printf "%s\n" "[tools]" "node = \"26.15.0\"" "jq = \"1.8.2\"" >mise.runtime.toml'
expect fail runtime-not-loaded 'rm .miserc.toml'
expect fail no-lockfile-setting 'sed -i.bak "/^lockfile = true/d" mise.toml'
expect fail no-platforms 'sed -i.bak "/^lockfile_platforms/d" mise.toml'
expect fail no-lock 'rm mise.lock'
expect fail no-runtime-lock 'rm mise.runtime.lock'
expect fail tool-not-locked 'sed -i.bak "/tools.hk/,/^$/d" mise.lock'
expect fail init-unlocked 'printf "init:\n    mise install\n" >Justfile'
# A copy of the check under scripts/ names the command in its own message:
# the breach is still reported, by name rather than by a crash.
dir="$tmp/init-unlocked-beside-copy"
good "$dir"
printf 'init:\n    mise install\n' >"$dir/Justfile"
mkdir "$dir/scripts"
cp "$check" "$dir/scripts/check-mise.sh"
out=$("$check" "$dir" 2>&1 || true)
if grep -q 'runs mise install --locked: init does' <<<"$out"; then
    echo "ok   init-unlocked-beside-copy"
else
    echo "FAIL init-unlocked-beside-copy: the locked-install breach is not reported"
    failed=1
fi
expect pass no-justfile 'rm Justfile'
expect fail ci-no-mise-version 'sed -i.bak "/version: 2026/d" .github/workflows/ci.yml'
expect fail ci-mise-too-old 'sed -i.bak "s/2026.11.9/2026.10.3/" .github/workflows/ci.yml'
expect pass ci-old-mise-old-lock 'sed -i.bak "s/2026.11.9/2026.10.3/" .github/workflows/ci.yml; sed -i.bak "s/lockfile_version = 4/lockfile_version = 3/" mise.lock mise.runtime.lock'
expect fail ci-auto-install 'sed -i.bak "/MISE_EXEC_AUTO_INSTALL/d" .github/workflows/ci.yml'
expect fail hk-apart 'sed -i.bak "s/2\.12\.0/2.5.0/g" hk.pkl'
expect pass no-workflow 'rm -r .github'
expect fail two-platforms 'sed -i.bak "s/, \"linux-arm64\"//" mise.toml'
expect pass init-in-script 'mkdir scripts; printf "mise install --locked\n" >scripts/init.sh; printf "init:\n    scripts/init.sh\n" >Justfile'
expect pass commented-lines 'sed -i.bak "s/^\[tools\]$/[tools] # tooling/; s/^lockfile = true$/lockfile = true # always/" mise.toml'
expect fail runtime-under-commented-header 'sed -i.bak "s/^\[tools\]$/[tools] # tooling/" mise.toml; printf "%s\n" "" "[tools.python]" "version = \"3.15.2\"" >>mise.toml'
expect fail runtime-core-prefix 'sed -i.bak "s/^just = .*/\"core:node\" = \"26.15.0\"/" mise.toml'
expect pass dotted-settings 'printf "%s\n" "settings.lockfile = true" "settings.lockfile_platforms = [\"macos-arm64\", \"linux-x64\", \"linux-arm64\"]" "[tools]" "just = \"1.59.0\"" "hk = \"2.12.0\"" "\"npm:typescript\" = \"7.0.2\"" >mise.toml'
expect pass commented-step 'printf "%s\n" "      # - uses: jdx/mise-action@0000000000000000000000000000000000000000" >>.github/workflows/ci.yml'
expect fail second-job-auto-install 'printf "%s\n" "jobs:" "  a:" "    env:" "      MISE_EXEC_AUTO_INSTALL: \"false\"" "    steps:" "      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "        with:" "          version: 2026.11.9" "  b:" "    steps:" "      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "        with:" "          version: 2026.11.9" >.github/workflows/ci.yml'
expect pass job-env-each-job 'printf "%s\n" "jobs:" "  a:" "    env:" "      MISE_EXEC_AUTO_INSTALL: \"false\"" "    steps:" "      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "        with:" "          version: 2026.11.9" "  b:" "    env:" "      MISE_EXEC_AUTO_INSTALL: \"false\"" "    steps:" "      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "        with:" "          version: 2026.11.9" >.github/workflows/ci.yml'
expect fail step-env-only 'printf "%s\n" "jobs:" "  a:" "    steps:" "      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "        with:" "          version: 2026.11.9" "        env:" "          MISE_EXEC_AUTO_INSTALL: \"false\"" "      - run: just check" >.github/workflows/ci.yml'
expect pass top-env-four-spaces-single-quoted 'printf "%s\n" "env:" "    MISE_EXEC_AUTO_INSTALL: '"'"'false'"'"'" "jobs:" "    a:" "        steps:" "            - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "              with:" "                  version: 2026.11.9" "    b:" "        steps:" "            - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" "              with:" "                  version: 2026.11.9" >.github/workflows/ci.yml'
expect fail version-on-another-step 'printf "%s\n" "env:" "  MISE_EXEC_AUTO_INSTALL: \"false\"" "jobs:" "  a:" "    steps:" "      - uses: actions/setup-thing@0000000000000000000000000000000000000000" "        with:" "          version: 2026.11.9" "      - uses: jdx/mise-action@d5574b52816a478f9d4e6529a3f6ff17a8a36785" >.github/workflows/ci.yml'
expect pass install-mid-line 'printf "init:\n    if true; then mise trust && mise install --locked; fi\n" >Justfile'
expect fail platform-in-comment 'sed -i.bak '"'"'s/, "linux-arm64"\]/] # "linux-arm64" later/'"'"' mise.toml'
expect pass platforms-multi-line 'sed -i.bak '"'"'s/^lockfile_platforms = .*/lockfile_platforms = [\n  "macos-arm64", # the laptop\n  "linux-x64",\n  "linux-arm64",\n]/'"'"' mise.toml'
expect fail platforms-extra 'sed -i.bak '"'"'s/"linux-arm64"\]/"linux-arm64", "windows-x64"]/'"'"' mise.toml'
expect pass lock-tracked 'git init -q . && git add -A'
expect fail lock-untracked 'git init -q . && git add -A && git rm -q --cached mise.lock'
expect fail sidecars-untracked 'mkdir -p .mise/locks/npm-typescript && touch .mise/locks/npm-typescript/aube-lock.yaml && git init -q . && git add -A && git rm -q -r --cached .mise'

exit $failed
