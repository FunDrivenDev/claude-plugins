#!/usr/bin/env bash
# Usage: check-mise.sh [dir]. Refuses a repo whose mise setup would let a run
# differ from another (fundrivenOS rules/ci/mise.md): a runtime outside
# mise.runtime.toml, a runtime file nothing loads, no lock or a lock that
# misses a tool, no locked install in the Justfile or its scripts, a workflow
# whose mise is unpinned or too old to read the lock, hk.pkl and the hk pin
# apart. Reads files only: no network, no install. Prints each breach on
# stderr. It reads the TOML shapes the repos use: a [tools] or [settings]
# table, a [tools.<name>] table and a dotted tools.<name> or settings.<key>
# line, each with or without a trailing comment.
set -euo pipefail

cd "${1:-.}"
status=0
fail() {
    echo "$1" >&2
    status=1
}

cfg=mise.toml
[[ -f $cfg ]] || cfg=.mise.toml
[[ -f $cfg ]] || {
    echo "no mise.toml here: every tool a recipe runs comes from one" >&2
    exit 1
}

# tools <file>: the names of its tools, one per line, unquoted.
tools() {
    awk '
        function name(s) { gsub(/^[[:space:]]*"?|"?[[:space:]]*$/, "", s); return s }
        /^[[:space:]]*\[/ {
            header = $0
            sub(/[[:space:]]*(#.*)?$/, "", header)
            in_tools = (header ~ /^[[:space:]]*\[tools\]$/)
            if (header ~ /^[[:space:]]*\[tools\..+\]$/) {
                sub(/^[[:space:]]*\[tools\./, "", header)
                sub(/\]$/, "", header)
                print name(header)
            }
            top = 0
            next
        }
        BEGIN { top = 1 }
        top && /^[[:space:]]*tools\./ {
            key = $0
            sub(/[[:space:]]*=.*/, "", key)
            sub(/^[[:space:]]*tools\./, "", key)
            print name(key)
        }
        in_tools && /^[[:space:]]*"?[A-Za-z0-9_:.\/@+-]+"?[[:space:]]*=/ {
            key = $0
            sub(/[[:space:]]*=.*/, "", key)
            print name(key)
        }' "$1"
}
# setting <file> <key>: the value of a setting, empty when absent.
setting() {
    awk -v key="$2" '
        /^[[:space:]]*\[/ {
            header = $0
            sub(/[[:space:]]*(#.*)?$/, "", header)
            in_settings = (header ~ /^[[:space:]]*\[settings\]$/)
            top = 0
            next
        }
        BEGIN { top = 1 }
        # bare: the line without a comment, a # inside quotes kept.
        function bare(s,    i, c, q, out) {
            q = 0
            out = ""
            for (i = 1; i <= length(s); i++) {
                c = substr(s, i, 1)
                if (c == "\"") q = !q
                if (c == "#" && !q) break
                out = out c
            }
            sub(/[[:space:]]*$/, "", out)
            return out
        }
        open {
            value = value " " bare($0)
            if (value ~ /\]/) { print value; exit }
            next
        }
        (in_settings && $0 ~ "^[[:space:]]*" key "[[:space:]]*=") ||
        (top && $0 ~ "^[[:space:]]*settings\\." key "[[:space:]]*=") {
            line = $0
            sub(/^[^=]*=[[:space:]]*/, "", line)
            value = bare(line)
            # An array spread over several lines runs to its closing bracket.
            if (value ~ /^\[/ && value !~ /\]/) { open = 1; next }
            print value
            exit
        }' "$1"
}
# older <a> <b>: version a sorts before version b.
older() { [[ $1 != "$2" && $(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1) == "$1" ]]; }
# runtime <tool>: it is a language runtime or Terraform, core: prefix or not.
runtime() {
    case ${1#core:} in
        rust | go | node | deno | bun | python | ruby | java | erlang | elixir | terraform) return 0 ;;
        *) return 1 ;;
    esac
}

# A realm per file (versions.md): the runtimes live in mise.runtime.toml.
while read -r tool; do
    [[ -n $tool ]] || continue
    if runtime "$tool"; then
        fail "$cfg: $tool is a runtime: it goes in mise.runtime.toml (Renovate's Runtime realm)"
    fi
done < <(tools "$cfg")

if [[ -f mise.runtime.toml ]]; then
    grep -qE '^env[[:space:]]*=[[:space:]]*\["runtime"\][[:space:]]*(#.*)?$' .miserc.toml 2>/dev/null ||
        fail '.miserc.toml: nothing loads mise.runtime.toml: add the line env = ["runtime"]'
    while read -r tool; do
        [[ -n $tool ]] || continue
        if ! runtime "$tool"; then
            fail "mise.runtime.toml: $tool is no runtime: it goes in mise.toml (the Tooling realm)"
        fi
    done < <(tools mise.runtime.toml)
fi

# The lock: asked for, for the three platforms, holding every tool.
[[ $(setting "$cfg" lockfile) == true ]] ||
    fail "$cfg: [settings] lockfile = true is missing: without it mise creates no lock"
platforms=$(setting "$cfg" lockfile_platforms | grep -oE '"[^"]*"' | tr -d '"' | sort -u | paste -sd ' ' - || true)
[[ $platforms == "linux-arm64 linux-x64 macos-arm64" ]] ||
    fail "$cfg: [settings] lockfile_platforms is [${platforms// /, }], not exactly macos-arm64, linux-x64, linux-arm64: the lock then holds other platforms than the ones that install"

in_git=false
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then in_git=true; fi
lock_format=0
for pair in "$cfg:mise.lock" "mise.runtime.toml:mise.runtime.lock"; do
    file=${pair%%:*}
    lock=${pair##*:}
    [[ -f $file ]] || continue
    if [[ ! -f $lock ]]; then
        fail "$lock is missing: run mise lock and commit it"
        continue
    fi
    while read -r tool; do
        [[ -n $tool ]] || continue
        grep -qF -e "[[tools.$tool]]" -e "[[tools.\"$tool\"]]" -e "[[tools.${tool#core:}]]" "$lock" ||
            fail "$lock: no entry for $tool: run mise lock and commit it"
    done < <(tools "$file")
    format=$(sed -n 's/^lockfile_version[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$lock" | head -n 1)
    if [[ ${format:-0} -gt $lock_format ]]; then lock_format=$format; fi
    if $in_git; then
        git ls-files --error-unmatch -- "$lock" >/dev/null 2>&1 || fail "$lock is not tracked: commit it"
    fi
done
if [[ -d .mise/locks ]] && $in_git; then
    [[ -n $(git ls-files -- .mise/locks) ]] ||
        fail ".mise/locks is not tracked: a locked install needs these dependency graphs"
fi

# The install: locked, on the laptop (a recipe, or the script it calls) and in CI.
shopt -s nullglob
for jf in Justfile justfile .justfile; do
    [[ -f $jf ]] || continue
    # This script's own copy names the command in its message: left out.
    scripts=()
    for s in scripts/*.sh; do [[ $s == scripts/check-mise.sh ]] || scripts+=("$s"); done
    grep -qE '^[^#]*(^|[^[:alnum:]_-])mise install [^#]*--locked' "$jf" ${scripts[@]+"${scripts[@]}"} /dev/null ||
        fail "$jf: no recipe, and no script under scripts/, runs mise install --locked: init does (just.md)"
    break
done

# The oldest mise that reads each lock format (mise's release notes, 2026.9.7,
# 2026.9.16, 2026.11.1 and 2026.11.15).
case $lock_format in
    0 | 1) need=2026.8.11 ;;
    2) need=2026.9.7 ;;
    3) need=2026.9.16 ;;
    4) need=2026.11.1 ;;
    *) need=2026.11.15 ;;
esac

# mise_steps <workflow>: a line per jdx/mise-action step, its exact mise
# version or "-" when its with: names none.
mise_steps() {
    awk '
        function indent(s) { match(s, /^ */); return RLENGTH }
        function close_step() { if (in_step && is_mise) print (ver == "" ? "-" : ver); in_step = 0 }
        /^[[:space:]]*(#|$)/ { next }
        {
            n = indent($0)
            if (in_step && n <= dash) close_step()
            if (!in_step && $0 ~ /^ *- /) { in_step = 1; dash = n; is_mise = 0; ver = "" }
            if (in_step && $0 ~ /^[ -]*uses:[[:space:]]*jdx\/mise-action@/) is_mise = 1
            if (in_step && $0 ~ /^ *version:[[:space:]]*["\047]?[0-9]{4}\.[0-9]+\.[0-9]+/) {
                v = $0
                sub(/^ *version:[[:space:]]*["\047]?/, "", v)
                sub(/[^0-9.].*$/, "", v)
                ver = v
            }
        }
        END { close_step() }' "$1"
}
# auto_install_on <workflow>: the jobs that use mise and leave
# MISE_EXEC_AUTO_INSTALL on: set "false" neither in the top-level env nor in the
# job's own env (a step's env leaves the job's later steps on).
auto_install_on() {
    awk '
        function indent(s) { match(s, /^ */); return RLENGTH }
        function close_job() { if (job != "" && uses && !off) left[++count] = job; job = "" }
        function is_off(s) { return s ~ /^ *MISE_EXEC_AUTO_INSTALL:[[:space:]]*["\047]?false["\047]?[[:space:]]*(#.*)?$/ }
        /^[[:space:]]*(#|$)/ { next }
        {
            n = indent($0)
            if (n == 0) {
                close_job()
                section = $0
                sub(/:.*/, "", section)
                job_n = -1
                next
            }
            if (section == "env") { if (is_off($0)) global_off = 1; next }
            if (section != "jobs") next
            if (job_n < 0) job_n = n
            if (n == job_n) {
                close_job()
                job = $0
                sub(/^ */, "", job)
                sub(/:.*/, "", job)
                uses = 0; off = 0; key_n = -1; in_env = 0
                next
            }
            if (key_n < 0) key_n = n
            if (n == key_n) in_env = ($0 ~ /^ *env:[[:space:]]*(#.*)?$/)
            else if (in_env && is_off($0)) off = 1
            if ($0 ~ /^[ -]*uses:[[:space:]]*jdx\/mise-action@/) uses = 1
        }
        # A top-level "false" covers every job.
        END { close_job(); if (!global_off) for (i = 1; i <= count; i++) print left[i] }' "$1"
}
for workflow in .github/workflows/*.yml .github/workflows/*.yaml; do
    steps=$(mise_steps "$workflow")
    [[ -n $steps ]] || continue
    unpinned=$(grep -c '^-$' <<<"$steps" || true)
    [[ $unpinned -eq 0 ]] ||
        fail "$workflow: $unpinned jdx/mise-action step(s) without an exact mise version: each names one"
    while read -r version; do
        [[ $version != - ]] || continue
        if older "$version" "$need"; then
            fail "$workflow: mise $version cannot read a lock of format $lock_format: it needs $need or later"
        fi
    done <<<"$steps"
    while read -r job; do
        [[ -n $job ]] || continue
        fail "$workflow: job $job uses mise and leaves MISE_EXEC_AUTO_INSTALL on: set it \"false\" in the top-level or the job's env, or a recipe could install a tool the job did not ask for"
    done < <(auto_install_on "$workflow")
done

# hk.pkl names hk's version twice; the pin installs it (versions.md).
if [[ -f hk.pkl ]]; then
    amended=$(sed -n 's|.*/hk@\([0-9][0-9.]*\)#.*|\1|p' hk.pkl | head -n 1)
    pin=$(awk -F'"' '/^[[:space:]]*hk[[:space:]]*=/ { print $2; exit }' "$cfg")
    if [[ -n $amended && -n $pin && $amended != "$pin" ]]; then
        fail "hk.pkl amends hk $amended, $cfg pins hk $pin: one version in both"
    fi
fi

exit $status
