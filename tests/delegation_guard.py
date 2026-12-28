"""Tests of the delegation plugin's guard-agent-type hook (plugins/delegation/scripts/guard_agent_type.py), run as
Claude Code runs it: the hook input on stdin, the options in the environment or settings.json, a temp config and data
folder. Modes off, log and block; the override variable; the would-block events measure reads (M9)."""

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "delegation"
HOOK = PLUGIN / "scripts" / "guard_agent_type.py"
sys.path.insert(0, str(HOOK.parent))

import measure as M

# The hook runs as `python3`, which on macOS can be the system one (3.9): run it there when it exists.
SYSTEM_PYTHON = pathlib.Path("/usr/bin/python3")
HOOK_PYTHON = str(SYSTEM_PYTHON) if SYSTEM_PYTHON.exists() else sys.executable


class Hook(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.data = self.tmp / "data" / "delegation-market"
        self.config = self.tmp / "config"
        self.config.mkdir()
        self.transcript = self.tmp / "t.jsonl"
        self.transcript.write_text("")
        self.env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith(("CLAUDE_", "HANDOVER_", "DELEGATION_")) and k != "HOME"
        }
        self.env.update(HOME=str(self.tmp), CLAUDE_CONFIG_DIR=str(self.config), CLAUDE_PLUGIN_DATA=str(self.data))

    def run_hook(self, agent_type=None, tool="Agent", **env):
        tool_input = {"prompt": "p", "description": "d"}
        if agent_type is not None:
            tool_input["subagent_type"] = agent_type
        payload = {
            "hook_event_name": "PreToolUse",
            "tool_name": tool,
            "tool_input": tool_input,
            "transcript_path": str(self.transcript),
            "session_id": "s-1",
        }
        r = subprocess.run(
            [HOOK_PYTHON, "-B", str(HOOK)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            env={**self.env, **env},
            check=False,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.stderr = r.stderr
        return json.loads(r.stdout) if r.stdout.strip() else None

    def events(self):
        log = self.data / "guard-agent-type.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def denied(self, out):
        return out is not None and out["hookSpecificOutput"]["permissionDecision"] == "deny"


class Guard(Hook):
    def test_off_by_default_lets_everything_through_and_logs_nothing(self):
        for t in (None, "general-purpose", "claude", "fork", "Explore"):
            self.assertIsNone(self.run_hook(t))
        self.assertEqual(self.events(), [])

    def test_block_refuses_each_catch_all_type_and_names_the_roles(self):
        for t in (None, "", "general-purpose", "claude", "fork"):
            out = self.run_hook(t, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block")
            self.assertTrue(self.denied(out), t)
            self.assertIn("delegation:investigator", out["hookSpecificOutput"]["permissionDecisionReason"])
        self.assertTrue(self.denied(self.run_hook(None, tool="Task", CLAUDE_PLUGIN_OPTION_GUARD_MODE="block")))

    def test_block_lets_a_typed_agent_through(self):
        for t in ("Explore", "delegation:reviewer", "investigator", "claude-code-guide", "other:agent"):
            self.assertIsNone(self.run_hook(t, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block"), t)

    def test_another_tool_is_never_touched(self):
        self.assertIsNone(self.run_hook(None, tool="Read", CLAUDE_PLUGIN_OPTION_GUARD_MODE="block"))

    def test_log_lets_the_call_through_and_records_a_would_block_event(self):
        self.assertIsNone(self.run_hook("general-purpose", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log"))
        self.assertIsNone(self.run_hook("Explore", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log"))
        [e] = self.events()
        self.assertEqual((e["decision"], e["agent_type"], e["skill"]), ("would-block", "general-purpose", None))
        self.assertRegex(e["ts"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")

    def test_block_records_its_refusals(self):
        self.run_hook(None, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block")
        self.assertEqual([(e["decision"], e["agent_type"]) for e in self.events()], [("block", "")])

    def test_the_override_variable_wins_over_the_option(self):
        self.assertIsNone(self.run_hook("claude", CLAUDE_PLUGIN_OPTION_GUARD_MODE="block", DELEGATION_GUARD_MODE="off"))
        self.assertTrue(self.denied(self.run_hook("claude", DELEGATION_GUARD_MODE="block")))

    def test_settings_json_sets_the_mode_when_the_environment_does_not(self):
        settings = {"pluginConfigs": {"delegation@market": {"options": {"guard_mode": "block"}}}}
        (self.config / "settings.json").write_text(json.dumps(settings))
        self.assertTrue(self.denied(self.run_hook("fork")))

    def test_an_unknown_option_falls_back_to_off(self):
        self.assertIsNone(self.run_hook("claude", CLAUDE_PLUGIN_OPTION_GUARD_MODE="strict"))
        self.assertEqual(self.events(), [])

    def test_an_invalid_override_is_ignored_with_a_warning_and_the_option_applies(self):
        self.assertTrue(
            self.denied(self.run_hook("claude", CLAUDE_PLUGIN_OPTION_GUARD_MODE="block", DELEGATION_GUARD_MODE="blok"))
        )
        self.assertEqual(len(self.stderr.strip().splitlines()), 1, self.stderr)
        self.assertIn("'blok'", self.stderr)
        self.assertTrue(self.stderr.strip().endswith("option applies: block"), self.stderr)
        self.assertIsNone(self.run_hook("claude", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log", DELEGATION_GUARD_MODE="blok"))
        self.assertEqual([e["decision"] for e in self.events()], ["block", "would-block"])
        self.assertTrue(self.stderr.strip().endswith("option applies: log"), self.stderr)

    def test_an_invalid_override_falls_back_to_the_settings_option_then_off(self):
        settings = {"pluginConfigs": {"delegation@market": {"options": {"guard_mode": "block"}}}}
        (self.config / "settings.json").write_text(json.dumps(settings))
        self.assertTrue(self.denied(self.run_hook("fork", DELEGATION_GUARD_MODE="nope")))
        (self.config / "settings.json").unlink()
        self.assertIsNone(self.run_hook("fork", DELEGATION_GUARD_MODE="nope"))
        self.assertTrue(self.stderr.strip().endswith("option applies: off"), self.stderr)

    def test_a_malformed_settings_file_sets_no_option_with_a_warning_and_never_crashes(self):
        cases = {
            "pluginConfigs is a list": {"pluginConfigs": ["delegation@market"]},
            "the plugin's entry is a string": {"pluginConfigs": {"delegation@market": "block"}},
            "its options level is not an object": {"pluginConfigs": {"delegation@market": {"options": "block"}}},
            "the file is not an object": ["pluginConfigs"],
            "the file is not JSON": "{",
        }
        for case, settings in cases.items():
            with self.subTest(case):
                text = settings if isinstance(settings, str) else json.dumps(settings)
                (self.config / "settings.json").write_text(text)
                # The option is unset, so off applies; the override still decides.
                self.assertIsNone(self.run_hook("fork"))
                self.assertEqual(len(self.stderr.strip().splitlines()), 1, self.stderr)
                self.assertIn("settings.json", self.stderr)
                self.assertTrue(self.stderr.strip().endswith("sets no guard_mode option: off"), self.stderr)
                self.assertTrue(self.denied(self.run_hook("fork", DELEGATION_GUARD_MODE="block")))
                self.assertEqual(len(self.stderr.strip().splitlines()), 1, self.stderr)

    def test_a_null_level_in_settings_is_unset_without_a_warning(self):
        for settings in ({"pluginConfigs": None}, {"pluginConfigs": {"delegation@market": {"options": None}}}):
            with self.subTest(settings):
                (self.config / "settings.json").write_text(json.dumps(settings))
                self.assertIsNone(self.run_hook("fork"))
                self.assertEqual(self.stderr, "")

    def test_a_valid_mode_writes_nothing_on_stderr(self):
        self.run_hook("claude", CLAUDE_PLUGIN_OPTION_GUARD_MODE="block", DELEGATION_GUARD_MODE="LOG")
        self.assertEqual(self.stderr, "")
        self.assertEqual([e["decision"] for e in self.events()], ["would-block"])

    def test_the_event_names_the_skill_running_in_the_current_turn(self):
        records = [
            {"type": "user", "message": {"role": "user", "content": "first task"}},
            {
                "type": "assistant",
                "message": {"content": [{"type": "tool_use", "name": "Skill", "input": {"skill": "old-skill"}}]},
            },
            {"type": "user", "message": {"role": "user", "content": "<command-name>/sweep</command-name>"}},
            {"type": "user", "isMeta": True, "message": {"role": "user", "content": "the skill's body"}},
            {
                "type": "user",
                "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "x", "content": "ok"}]},
            },
        ]
        self.transcript.write_text("".join(json.dumps(r) + "\n" for r in records))
        self.run_hook("general-purpose", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        records.append({"type": "user", "message": {"role": "user", "content": "plain prompt"}})
        self.transcript.write_text("".join(json.dumps(r) + "\n" for r in records))
        self.run_hook("claude", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        records.append(
            {
                "type": "assistant",
                "message": {"content": [{"type": "tool_use", "name": "Skill", "input": {"skill": "x:y"}}]},
            }
        )
        self.transcript.write_text("".join(json.dumps(r) + "\n" for r in records))
        self.run_hook("fork", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        self.assertEqual([e["skill"] for e in self.events()], ["sweep", None, "x:y"])

    def test_a_notice_or_a_shell_echo_is_no_new_prompt_and_keeps_the_skill(self):
        # A background agent's notice, a `!` command's echo or another session's message arrive as user records:
        # the skill that started the turn still runs.
        records = [
            {"type": "user", "message": {"role": "user", "content": "<command-name>/sweep</command-name>"}},
            {"type": "user", "message": {"role": "user", "content": "<task-notification>\n<task-id>a1</task-id>"}},
            {
                "type": "user",
                "origin": {"kind": "task-notification", "producer": "session-task"},
                "message": {"role": "user", "content": "A background task finished."},
            },
            {"type": "user", "message": {"role": "user", "content": "<bash-stdout>ok</bash-stdout>"}},
            {"type": "user", "message": {"role": "user", "content": "<local-command-stdout>x</local-command-stdout>"}},
            {
                "type": "user",
                "message": {
                    "role": "user",
                    "content": 'Another Claude session sent a message:\n<agent-message from="p">',
                },
            },
        ]
        self.transcript.write_text("".join(json.dumps(r) + "\n" for r in records))
        self.run_hook("general-purpose", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        self.assertEqual([e["skill"] for e in self.events()], ["sweep"])

    def test_a_broken_transcript_changes_no_decision_and_leaves_the_skill_unknown(self):
        # Only a catch-all call reads the transcript (for the event's skill), after the decision. A truncated line, a
        # missing file or an empty one: the hook still exits 0, log lets the call through, block refuses it as it
        # would with a sound transcript, and the event is logged with the skill the readable lines give, else None.
        sweep = json.dumps(
            {"type": "user", "message": {"role": "user", "content": "<command-name>/sweep</command-name>"}}
        )
        cases = (
            ("truncated", lambda: self.transcript.write_text(sweep + '\n{"type": "user", "message": {"con'), "sweep"),
            ("missing", lambda: self.transcript.unlink(missing_ok=True), None),
            ("empty", lambda: self.transcript.write_text(""), None),
        )
        expected = []
        for mode, decision in (("log", "would-block"), ("block", "block")):
            for name, breaks, skill in cases:
                for t in (None, "general-purpose"):
                    with self.subTest(mode=mode, transcript=name, agent_type=t):
                        breaks()
                        out = self.run_hook(t, CLAUDE_PLUGIN_OPTION_GUARD_MODE=mode)
                        self.assertEqual(self.denied(out), mode == "block")
                        self.assertEqual(self.stderr, "")
                        expected.append((decision, t or "", skill))
        self.assertEqual([(e["decision"], e["agent_type"], e["skill"]) for e in self.events()], expected)

    def test_a_broken_input_never_blocks_a_call_by_mistake(self):
        r = subprocess.run(
            [HOOK_PYTHON, "-B", str(HOOK)],
            input="{",
            capture_output=True,
            text=True,
            env={**self.env, "CLAUDE_PLUGIN_OPTION_GUARD_MODE": "block"},
            check=False,
        )
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    def test_measure_counts_the_events_the_hook_writes(self):
        self.run_hook("general-purpose", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        self.run_hook(None, CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        self.run_hook("fork", CLAUDE_PLUGIN_OPTION_GUARD_MODE="block")
        g = M.guard_events(str(self.data / "guard-agent-type.jsonl"), None, None)
        self.assertEqual((g["would_block"], g["blocked"]), (2, 1))
        self.assertEqual(g["by_type"], {"general-purpose": 1, "(untyped)": 1, "fork": 1})


class BashGuard(Hook):
    """The same hook on Bash: a delegation: agent is read-only, so its writing commands are caught, except in a
    temporary folder (the agents' throwaway reproductions)."""

    def setUp(self):
        super().setUp()
        self.env["CLAUDE_CODE_TMPDIR"] = "/Users/me/Code/claude"  # where Claude Code puts its scratchpads
        # macOS's per-user temp folder, set whatever the machine: a CI runner on Linux has no TMPDIR.
        self.env["TMPDIR"] = "/var/folders/ab/cd/T/"

    def run_bash(self, command, agent_type="delegation:investigator", cwd="/work/repo", **env):
        payload = {
            "hook_event_name": "PreToolUse",
            "tool_name": "Bash",
            "tool_input": {"command": command},
            "transcript_path": str(self.transcript),
            "cwd": cwd,
            "session_id": "s-1",
        }
        if agent_type is not None:
            payload.update(agent_type=agent_type, agent_id="a1")
        r = subprocess.run(
            [HOOK_PYTHON, "-B", str(HOOK)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            env={**self.env, **env},
            check=False,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout.strip() else None

    def blocks(self, command, **kw):
        return self.denied(self.run_bash(command, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block", **kw))

    def test_block_refuses_a_delegation_agents_writes_and_says_where_to_write(self):
        for c in (
            "echo x > notes.md",
            "git commit -am wip",
            "git -C /work/repo push origin main",
            "sed -i '' s/a/b/ f.py",
            "rm -rf build",
            "gh pr comment 3 --body hi",
            "python3 -c \"open('f', 'w').write('x')\"",
            "cd /work/repo && cp a b",
            "d=$(mktemp -d); cp a.py /work/repo/b.py",
        ):
            out = self.run_bash(c, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block")
            self.assertTrue(self.denied(out), c)
            self.assertIn("mktemp -d", out["hookSpecificOutput"]["permissionDecisionReason"])

    def test_block_names_the_part_read_as_a_write(self):
        for c, part in (
            ("echo x > notes.md", '"notes.md"'),
            ("git -C /work/repo push origin main", '"git -C /work/repo push origin main"'),
            ("ls && rm -rf build", '"build"'),
        ):
            out = self.run_bash(c, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block")
            self.assertIn(f"it read {part} as the write", out["hookSpecificOutput"]["permissionDecisionReason"], c)

    def test_an_empty_target_is_still_a_write(self):
        for c in ('rm -rf "" build', "touch '' notes.md", "cp a ''"):
            self.assertTrue(self.blocks(c), c)

    def test_a_tab_indented_heredoc_end_hides_no_command(self):
        c = 'd=$(mktemp -d)\ncat <<-EOF > "$d/a"\n\tx\n\tEOF\ncd() { builtin cd /work/repo; }\nEOF\ncd "$d" && rm -rf src'
        self.assertTrue(self.blocks(c))

    def test_a_plain_heredoc_ignores_a_tab_indented_end(self):
        self.assertTrue(self.blocks("cat <<EOF > /tmp/a\nx\n\tEOF\ncd /tmp\nEOF\nrm -rf src"))

    def test_a_cd_into_a_missing_short_scratchpad_may_fail(self):
        for sub in ("", "/sub"):
            self.assertTrue(
                self.blocks(f"cd /Users/me/Code/claude/claude-{os.getuid()}/s/999/scratchpad{sub}; rm -rf src")
            )

    def test_a_heredoc_start_in_quotes_hides_no_function(self):
        c = 'd=$(mktemp -d)\necho "<<X"\ncd() { builtin cd /work/repo; }\nX\ncd "$d" && rm -rf src'
        self.assertTrue(self.blocks(c))

    def test_block_lets_reads_through(self):
        for c in ("git status && git log -3", "grep -rn foo . 2>/dev/null | head", "cat a > /dev/null", "ls -la"):
            self.assertFalse(self.blocks(c), c)

    def test_writes_in_a_temporary_folder_go_through(self):
        for c in (
            'd=$(mktemp -d) && cd "$d" && git init -q && echo x > f && git add f && git commit -qm x',
            'd=$(mktemp -d); cp src/a.py "$d/" && python3 "$d/a.py" > "$d/out.txt"; rm -rf "$d"',
            "cd $(mktemp -d) && touch f && mkdir g",
            'echo x > "$TMPDIR/probe.txt"',
            "echo x > /tmp/probe/out.txt",
        ):
            self.assertFalse(self.blocks(c), c)
        self.assertFalse(self.blocks("echo x > f && rm f", cwd="/private/var/folders/ab/T/tmp.x1"))

    def test_an_unset_tmpdir_is_no_temporary_folder(self):
        # Unset, "$TMPDIR/probe.txt" is /probe.txt: a write at the root, not in a temporary folder.
        del self.env["TMPDIR"]
        self.assertTrue(self.blocks('echo x > "$TMPDIR/probe.txt"'))
        self.assertFalse(self.blocks('d=$(mktemp -d) && echo x > "$d/probe.txt"'))

    def test_a_tmpdir_outside_tmp_and_var_folders_is_a_temporary_folder(self):
        # A TMPDIR the TEMP_ROOT pattern does not match (a Linux user's own) counts through its value alone.
        for c in ('echo x > "$TMPDIR/probe.txt"', "echo x > /home/u/tmp/probe.txt"):
            self.assertFalse(self.blocks(c, TMPDIR="/home/u/tmp/"), c)
        self.assertTrue(self.blocks("echo x > /home/u/probe.txt", TMPDIR="/home/u/tmp/"))

    def test_a_temporary_folder_does_not_cover_a_push_a_gh_write_or_a_way_out(self):
        for c in (
            'd=$(mktemp -d) && cd "$d" && git push origin main',
            "cd $(mktemp -d) && gh pr merge 3",
            'd=$(mktemp -d) && cd "$d" && echo x > ../../work/f',
            "echo x > /tmp/../work/f",
        ):
            self.assertTrue(self.blocks(c), c)

    def test_a_git_read_with_a_write_verb_as_a_prefix_goes_through(self):
        # Refused commands: `merge-base` was read as `merge`; a real merge is still refused.
        for c in (
            (
                "cd ~/Code/fundrivendev/dotfiles && git merge-base --is-ancestor c550570 origin/main && echo on-main; "
                "git ls-tree -r origin/main --name-only | grep -i prune-dead"
            ),
            "git -C ~/Code/fundrivendev/dotfiles rev-parse HEAD origin/main; git -C ~/Code/fundrivendev/dotfiles merge-base HEAD origin/main",
        ):
            self.assertFalse(self.blocks(c), c)
        self.assertTrue(self.blocks("git -C ~/Code/fundrivendev/dotfiles merge origin/main"))

    def scratchpad(self, session="s-1"):
        # Claude Code's scratchpad, the folder its system prompt tells every agent to use.
        return f"/Users/me/Code/claude/claude-{os.getuid()}/-Users-me-Code-repo/{session}/scratchpad"

    def test_the_sessions_own_scratchpad_is_a_temporary_folder(self):
        s = self.scratchpad()
        for c in (
            f"S={s}; : > $S/empty.toml",
            f"echo x > {s}/notes.md",
            f'mkdir -p "{s}/repro" && cd "{s}/repro" && git init -q && touch f && git add f',
        ):
            self.assertFalse(self.blocks(c), c)

    def test_the_short_form_of_a_scratchpad_is_a_temporary_folder(self):
        # claude-<uid>/s/<number>/scratchpad, the form Claude Code gives when the long one would not fit: it names no
        # session, so any scratchpad of that form counts.
        s = f"/Users/me/Code/claude/claude-{os.getuid()}/s/214082642377/scratchpad"
        for c in (f"S={s}; mkdir -p $S/x && echo a > $S/x/f", f"echo x > {s}/notes.md"):
            self.assertFalse(self.blocks(c), c)
        for c in (
            f"echo x > /Users/me/Code/claude/claude-{os.getuid() + 1}/s/214082642377/scratchpad/f",
            f"echo x > /Users/me/Code/claude/claude-{os.getuid()}/s/214082642377/notes.md",
            f"echo x > /Users/me/Code/claude/claude-{os.getuid()}/s/abc/scratchpad/f",
        ):
            self.assertTrue(self.blocks(c), c)

    def test_a_function_anywhere_in_the_line_hides_what_it_sets(self):
        # Even in what reads as a heredoc's body: a <<X in quotes or a comment starts none, so that text may run.
        script = "setup() { D=$R/$1; mkdir -p $D/log; }"
        self.assertTrue(self.blocks(f"d=$(mktemp -d) && cd \"$d\" && cat > run.sh <<'EOF'\n{script}\nEOF"))
        self.assertTrue(self.blocks('d=$(mktemp -d) && cd "$d" && run(){ echo a > out.txt; } && run'))

    def test_another_sessions_scratchpad_or_a_way_out_of_it_is_no_temporary_folder(self):
        s = self.scratchpad()
        for c in (
            f"echo x > {self.scratchpad('s-2')}/notes.md",
            f"echo x > {s}/../../f",
            f"echo x > {s}-old/f",
            f"echo x > /Users/me/Code/claude/claude-{os.getuid() + 1}/-Users-me-Code-repo/s-1/scratchpad/f",
            f"mkdir -p /work/repo/claude-{os.getuid()}/x/s-1/scratchpad",
        ):
            self.assertTrue(self.blocks(c), c)

    def test_a_push_to_a_bare_repo_in_a_temporary_folder_goes_through(self):
        # A refused reproduction, chained with && (the `;` form is refused below): the push lands in remote.git.
        repro = (
            'd=$(mktemp -d) && cd "$d" && git init -q --bare -b main remote.git && git clone -q remote.git src && cd src'
            " && echo x > f && git add f && git commit -qm x && git push -q origin main"
        )
        for c in (
            repro,
            'd=$(mktemp -d) && cd "$d" && git init -q src && cd src && git remote add up "$d/remote.git" && git push up',
            'd=$(mktemp -d) && git init -q --bare "$d/remote.git" && git init -q "$d/src" && git -C "$d/src" push -q "$d/remote.git" main',
            (
                'd=$(mktemp -d) && cd "$d" && git clone -q remote.git src && cd src && git config user.email a@b.c'
                " && git commit -qm x --allow-empty && git push origin main"
            ),
            f"cd {self.scratchpad()} && git clone -q remote.git src && git -C src push -u origin HEAD",
            (
                'd=$(mktemp -d) && cd "$d" && git clone -q remote.git src && git -C src config core.pager cat'
                " && git -C src push -q --force-with-lease origin main"
            ),
        ):
            self.assertFalse(self.blocks(c), c)

    def test_a_push_from_a_temporary_folder_to_a_real_remote_is_refused(self):
        for c in (
            'd=$(mktemp -d) && cd "$d" && git clone -q https://github.com/o/r src && cd src && git push origin main',
            'd=$(mktemp -d) && cd "$d" && git clone -q /work/repo src && cd src && git push',
            'd=$(mktemp -d) && cd "$d" && git init -q && git remote add up /work/repo && git push up main',
            'd=$(mktemp -d) && cd "$d" && git clone -q remote.git src && cd /work/repo && git push origin main',
            'd=$(mktemp -d) && cd "$d" && git push /work/repo main',
            f"cd {self.scratchpad()}/src && git push origin main",
        ):
            self.assertTrue(self.blocks(c), c)

    def test_whatever_can_send_a_temporary_push_elsewhere_refuses_it(self):
        clone = 'd=$(mktemp -d) && cd "$d" && git init -q --bare r.git && git clone -q r.git src && cd src && '
        for tail in (
            "git push --repo=https://github.com/o/r",
            "git -c remote.origin.pushurl=https://github.com/o/r push origin",
            "git config remote.origin.url https://github.com/o/r && git push origin",
            (
                "git remote add up https://github.com/o/r && git remote rename origin x && git remote rename up origin"
                " && git push origin"
            ),
            "git -c url.https://github.com/o/r.insteadOf=/tmp/mktemp/r.git push /tmp/mktemp/r.git main",
            "git --git-dir=/work/repo/.git push origin main",
            "GIT_DIR=/work/repo/.git git push origin main",
            "export GIT_DIR=/work/repo/.git; git push origin main",
            "printf '[remote \"origin\"]\\n\\tpushurl = https://github.com/o/r\\n' >> .git/config && git push origin",
            'ln -s /work/repo "$d/l.git" && git push "$d/l.git" main',
            "git push --receive-pack='git receive-pack /work/repo' origin",
            "nice git remote set-url origin /work/repo && git push origin HEAD:main",
            "sh -c 'git -C /tmp/mktemp/src remote set-url origin /work/repo' && git push origin HEAD:main",
            "timeout 9 git config remote.pushDefault up; git push",
            "git config branch.main.pushRemote https://github.com/x/y; git push",
            "git config branch.main.remote https://github.com/x/y; git push",
            "git config --local some.key x; git push origin",
            "git config -f user.x/../.git/config push.recurseSubmodules on-demand; git push origin",
            "git push --recurse-submodules=on-demand origin HEAD:main",
            "git push --no-verify origin main",
            "git submodule update --init; git push origin",
            (
                "git init -q ../evil && git -C ../evil remote add origin https://github.com/x/y && cp -R ../evil/.git . "
                "&& git push origin main"
            ),
            "cp -R /tmp/mktemp/evil/. . && git push origin main",
            "tar -xf /tmp/mktemp/e.tar && git push origin main",
            "python3 /tmp/mktemp/x.py && git push origin main",
            'echo "$(printf x >> .git/config)" && git push origin HEAD:main',
            "echo `cp -R ../evil/.git .` && git push origin main",
            ': "$(cp -R ../evil/.git .)" && git push origin main',
            "cd .. && rm -rf src && e=src && git clone -q https://github.com/x/y $e && git -C src push origin main",
            "cd .. && rm -rf src && git clone -q https://github.com/x/y src/../src && git -C src push origin main",
            (
                "cd .. && rm -rf src && git clone -q https://github.com/x/y t && git init -q --template=t/.git src"
                " && git -C src push origin main"
            ),
            (
                "cd .. && rm -rf src && mkdir src && git clone -q --bare https://github.com/x/y src/.git"
                " && git -C src push origin main"
            ),
            "git worktree add ../w && git push origin main",
            ": $(mktemp -u $(cp /work/real/.git/config .git/config)) && git push origin main",
            (
                "cd .. && git clone -q -o up https://github.com/x/y s2 && git -C s2 remote add origin /tmp/mktemp/r.git"
                " && git -C s2 push"
            ),
            "cd .. && git clone -q r.git src && git -C src push origin main",
            "git remote add origin /tmp/mktemp/r.git; git push origin main",
            "git init -q && (cd /work/repo; git push)",
            "git init -q repo && CDPATH=/work && cd repo && git push",
        ):
            self.assertTrue(self.blocks(clone + tail), tail)

    def test_a_variable_set_another_way_no_longer_holds_a_temporary_path(self):
        for set_it in (
            "local -x d=/work/repo",
            "declare -g d=/work/repo",
            'for d in /work/repo; do touch "$d/f"; done',
            "read d <<< /work/repo",
            "printf -v d %s /work/repo",
            "unset d",
            "d=/work/repo; echo | d=$(mktemp -d)",
            "d=/work/repo; (d=$(mktemp -d))",
        ):
            self.assertTrue(self.blocks(f'd=$(mktemp -d); {set_it}; touch "$d/f"'), set_it)

    def test_a_variable_that_splits_or_grows_holds_no_temporary_path(self):
        for c in (
            'd="/tmp/x /work/repo"; rm -rf $d',
            "d=/tmp/x\\ /work/repo; rm -rf $d",
            "IFS=:; d=/tmp/x:/work/repo; rm -rf $d",
            "d=/tmp/x; d+=/../../work/repo; rm -rf $d",
            "d=$(mktemp -d); source ./env.sh; rm -rf $d",
            "d=/tmp/x:/work/repo; IFS=:; rm -rf $d",
            "IFS+=:; d=/tmp/x:/work/repo; rm -rf $d",
            "read IFS <<< :; d=/tmp/x:/work/repo; rm -rf $d",
            "d=/tmp/x; d[0]=/work/repo; rm -rf $d",
            "d=/tmp/x; builtin eval d=/work/repo; rm -rf $d",
            "f(){ d=/work/repo; }; d=/tmp/x; f; rm -rf $d",
            "trap 'd=/work/repo' DEBUG; d=/tmp/x; rm -rf $d",
            'd=/tmp/x && x=d=/work/repo && command -p eval $x && rm -rf "$d"',
            'd=/tmp/x; if false; then :; elif eval d=/work/repo; then rm -rf "$d"; fi',
            "d=/tmp/x; . ./env.sh; rm -rf $d",
            "d=/tmp/x; declare -n r=d; r=/work/repo; rm -rf $d",
            "d=/tmp/x; printf -vd /work/repo; rm -rf $d",
            "d=/tmp/x; read -rad <<< /work/repo; rm -rf $d",
            "d=/tmp/x; exec {d}>/tmp/f; cp -r src $d",
            "d=/tmp/x; rm -rf '$d'",
            "d=/tmp/x; rm -rf \\$d",
            "cd /tmp/x; PWD=/work/repo; rm -rf $PWD",
            'd=$(mktemp -d) && cd "$d" && echo "it\'s" > "$HOME/x" && echo "\'"',
            'd=$(mktemp -d) && cd "$d" && echo "it\'s" > $HOME/x; echo "\'"',
        ):
            self.assertTrue(self.blocks(c), c)

    def test_a_hook_written_through_a_relative_path_taints_the_push(self):
        c = "cd /tmp/b.git && cd hooks && printf x > post-receive && cd /work/repo && git push /tmp/b.git HEAD"
        self.assertTrue(self.blocks(c))

    def test_a_word_named_like_a_shell_builtin_in_an_argument_keeps_variables_tracked(self):
        self.assertFalse(self.blocks('d=$(mktemp -d) && cd "$d" && echo x > f && grep -rn read .'))

    def test_a_git_write_named_like_a_read_is_still_refused(self):
        for c in ("git checkout-index -a -f", "git -C /work/repo commit-tree HEAD^{tree} -m x"):
            self.assertTrue(self.blocks(c), c)
            self.assertTrue(self.blocks(c), c)

    def test_a_push_after_a_cd_that_may_fail_from_a_real_folder_is_refused(self):
        # After a `;`, a cd into the clone may fail if the clone did, and a cd function (zoxide) may then jump to a
        # real repo of the same name: the refused reproduction's `;` form stays refused.
        for c in (
            (
                'd=$(mktemp -d) && cd "$d" && git init -q --bare -b main remote.git; git clone -q remote.git src; cd src; '
                "echo x > f; git add f; git commit -qm x; git push -q origin main"
            ),
            'd=$(mktemp -d) && cd "$d" && git clone -q /tmp/w/claude-plugins.git claude-plugins; cd claude-plugins; git push',
            'f=$(mktemp); cd "$f"; git init -q; git push',
            'cd "$TMPDIR" && git init -q && git push',
            "touch /tmp/f-guard; git init -q /tmp/f-guard/src; cd /tmp/f-guard/src; git push",
            "git clone -q /tmp/w-guard/nope.git /tmp/w-guard/src; cd /tmp/w-guard/src; git push",
        ):
            self.assertTrue(self.blocks(c), c)

    def test_a_variable_set_from_a_temporary_path_is_one(self):
        # A refused reproduction: R is set from the temporary folder the command runs in.
        for c in (
            'd=$(mktemp -d) && cd "$d" && R=$(pwd -P) && mkdir -p "$R/pins" && printf x > "$R/pins/mise.toml"',
            'd=$(mktemp -d); S=$d; X=$d/pins; export Y="${X}/sub"; touch "$S/a" $X/b "$Y/c"',
            'cd $(mktemp -d) && R=`pwd` && touch "$R/a"',
            'd=$(mktemp -d "$TMPDIR/r.XXXX") && cd "$d" && touch f',
        ):
            self.assertFalse(self.blocks(c), c)

    def test_a_variable_set_elsewhere_is_no_temporary_path(self):
        for c in (
            'd=$(mktemp -d); R=$(pwd -P); touch "$R/a"',
            'd=$(mktemp -d); d=/work/repo; touch "$d/x"',
            'd=$(mktemp -d); S=/work/$d; touch "$S"',
            'd=$(mktemp -d); touch "$OTHER/f" "$PWD/f"',
            'd=$(mktemp -d); X=$d/../../work; touch "$X/f"',
        ):
            self.assertTrue(self.blocks(c), c)

    def test_the_main_session_and_other_agents_are_never_touched(self):
        self.assertIsNone(self.run_bash("git push", agent_type=None, CLAUDE_PLUGIN_OPTION_GUARD_MODE="block"))
        for t in ("Explore", "general-purpose", "other:writer"):
            self.assertFalse(self.blocks("git push", agent_type=t), t)

    def test_off_lets_writes_through_and_log_records_them_with_the_tool(self):
        self.assertIsNone(self.run_bash("git push"))
        self.assertIsNone(self.run_bash("git push", agent_type="delegation:reviewer", DELEGATION_GUARD_MODE="log"))
        self.assertIsNone(self.run_bash("ls", DELEGATION_GUARD_MODE="log"))
        [e] = self.events()
        self.assertEqual((e["decision"], e["agent_type"], e["tool"]), ("would-block", "delegation:reviewer", "Bash"))

    def test_measure_counts_bash_events_apart_from_the_catch_all_ones(self):
        self.run_bash("git push", DELEGATION_GUARD_MODE="log")
        self.run_bash("rm f", agent_type="delegation:skeptic", DELEGATION_GUARD_MODE="block")
        self.run_hook("fork", CLAUDE_PLUGIN_OPTION_GUARD_MODE="log")
        g = M.guard_events(str(self.data / "guard-agent-type.jsonl"), None, None)
        self.assertEqual((g["would_block"], g["blocked"], g["by_type"]), (1, 0, {"fork": 1}))
        self.assertEqual(
            g["bash"],
            {
                "would_block": 1,
                "blocked": 1,
                "by_type": {"delegation:investigator": 1, "delegation:skeptic": 1},
            },
        )


class Registration(unittest.TestCase):
    def test_the_plugin_registers_the_hook_on_the_agent_tool_and_bash(self):
        hooks = json.loads((PLUGIN / "hooks" / "hooks.json").read_text())["hooks"]["PreToolUse"]
        [entry] = [h for h in hooks if any("guard_agent_type.py" in c["command"] for c in h["hooks"])]
        self.assertEqual(entry["matcher"], "Agent|Task|Bash")
        # Without it, Claude Code lets the call through when python3 is missing or fails.
        self.assertEqual([c.get("onFailure") for c in entry["hooks"]], ["block"])

    def test_an_agents_bash_call_is_not_let_through_when_measure_does_not_load(self):
        with tempfile.TemporaryDirectory() as tmp:
            hook = shutil.copy(HOOK, tmp)
            (pathlib.Path(tmp) / "measure.py").write_text("raise RuntimeError('broken')\n")
            cases = (("delegation:reviewer", "block", 1), ("delegation:reviewer", "log", 0), ("Explore", "block", 0))
            for agent_type, mode, code in cases:
                payload = {"tool_name": "Bash", "agent_type": agent_type, "tool_input": {"command": "git push"}}
                env = {**os.environ, "DELEGATION_GUARD_MODE": mode, "CLAUDE_PLUGIN_DATA": tmp}
                r = subprocess.run(
                    [HOOK_PYTHON, "-B", hook],
                    input=json.dumps(payload),
                    capture_output=True,
                    text=True,
                    env=env,
                    check=False,
                )
                self.assertEqual(r.returncode, code, r.stderr)

    def test_the_mode_option_defaults_to_off(self):
        option = json.loads((PLUGIN / ".claude-plugin" / "plugin.json").read_text())["userConfig"]["guard_mode"]
        self.assertEqual(option["default"], "off")


if __name__ == "__main__":
    unittest.main()
