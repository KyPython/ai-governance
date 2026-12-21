"""Behavioral tests for the `policy` job of .github/workflows/governance.yml.

Each test runs the job's real Python script against a throwaway git repo and
cites the spec criterion it verifies (specs/ai-governance-gate/requirements.md).
Run: python3 -m unittest discover -s tests -v
"""
import json, os, re, subprocess, tempfile, textwrap, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / ".github/workflows/governance.yml").read_text()
def step_script(after, until):
    """The Python body of the first `shell: python3 {0}` step after `after`, up to `until`."""
    tail = WORKFLOW.split(after, 1)[1]
    return textwrap.dedent(tail.split("shell: python3 {0}\n        run: |\n", 1)[1].split(until, 1)[0])


POLICY = step_script("- name: Governance policy checks", "\n  security:")
TEST_PARSER = step_script("- name: Parse test results (scorecard)", "\n  policy:")
SCORECARD = step_script("- name: Scorecard (machine-readable summary)", "\n      - name: Upload scorecard artifact")
TEMPLATE = (ROOT / "templates/ai-governance.yml").read_text()
ROLES_FIXTURE = "version: 1\nowner: KyPython\nspec_paths:\n  - specs/\n  - .kiro/specs/\nroles:\n  spec-author:\n    identities:\n      - KyPython\n      - kiro-agent[bot]\n    standing:\n      - KyPython\n      - kiro-agent[bot]\n  coder:\n    identities:\n      - cursor[bot]\n      - cursoragent\n      - kiro-agent[bot]\n      - codex\n      - chatgpt-codex-connector[bot]\n"

SPEC = """# Requirements: demo
### Requirement 1: Demo (DEMO-1)
#### Acceptance Criteria
1. DEMO-1.1 WHEN a user greets THEN the system SHALL answer hello.
"""
KY = ("KyPython", "179089861+KyPython@users.noreply.github.com")
KIRO = ("kiro-agent[bot]", "123+kiro-agent[bot]@users.noreply.github.com")
KIRO_REAL = ("Kiro Agent", "244629292+kiro-agent@users.noreply.github.com")
CURSOR = ("cursor[bot]", "206951365+cursor[bot]@users.noreply.github.com")
CURSOR_REAL = ("Cursor Agent", "cursoragent@cursor.com")
WEBFLOW = ("GitHub", "noreply@github.com")


# Keep temp-repo git commands independent of the developer's global/system git config (e.g. a global
# core.excludesFile that ignores `.kiro/specs/` would stop `git add -A` from staging spec fixtures).
GIT_ISOLATION = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}


def sh(cwd, *args, env=None):
    env = {**(os.environ if env is None else env), **GIT_ISOLATION}
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True, env=env).stdout.strip()


class Repo:
    def __init__(self, base_files=None):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        sh(self.dir, "git", "init", "-q", "-b", "main")
        self.roles_file = self.dir / ".test-roles.yml"
        self.roles_file.write_text(ROLES_FIXTURE)
        files = {".gitignore": ".test-roles.yml\\n", "AGENTS.md": "<!-- AI-GOVERNANCE:v1 -->\n", ".github/CODEOWNERS": "* @KyPython\n",
                 "package.json": json.dumps({"name": "x", "scripts": {"test": "node --test"}, "dependencies": {"a": "1.0.0"}}, indent=2),
                 "src/app.js": "export const x = 1;\n"}
        files.update(base_files or {})
        self.write(files)
        self.base = self.commit("base", KY, KY)
        sh(self.dir, "git", "checkout", "-q", "-b", "feature")

    def write(self, files):
        for name, content in files.items():
            p = self.dir / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content)

    def commit(self, msg, author=KY, committer=None):
        committer = committer or author
        env = dict(os.environ, **GIT_ISOLATION, GIT_AUTHOR_NAME=author[0], GIT_AUTHOR_EMAIL=author[1],
                   GIT_COMMITTER_NAME=committer[0], GIT_COMMITTER_EMAIL=committer[1])
        sh(self.dir, "git", "add", "-A")
        sh(self.dir, "git", "commit", "-q", "--allow-empty", "-m", msg, env=env)
        return sh(self.dir, "git", "rev-parse", "HEAD")

    def policy(self, body="Closes #1\n\nSpec: specs/demo", title="feat(app): change", head_ref="feature",
               author=KY, committer=None, opener="KyPython", repo="KyPython/demo", roles=None, output=None, head_sha=None):
        head = self.commit("change", author, committer)
        summary = self.dir / ".summary"
        env = dict(os.environ, **GIT_ISOLATION, EVENT_NAME="pull_request", PR_TITLE=title, PR_BODY=body, PR_BASE_SHA=self.base,
                   PR_HEAD_SHA=head if head_sha is None else head_sha, PR_HEAD_REF=head_ref, PUSH_BEFORE="", PUSH_AFTER=head, REQUIRE_ISSUE="false",
                   ENFORCE_TITLE="true", STC_MODE="off", BASELINE_MODE="changed", PR_AUTHOR=opener, REPO=repo,
                   ROLES_FILE=str(self.roles_file if roles is None else roles), GITHUB_STEP_SUMMARY=str(summary), GITHUB_OUTPUT=str(output or os.devnull))
        p = subprocess.run(["python3", "-c", POLICY], cwd=self.dir, env=env, capture_output=True, text=True)
        summary.unlink(missing_ok=True)
        return p.returncode, p.stdout + p.stderr


class Base(unittest.TestCase):
    def repo(self, base_files=None):
        r = Repo(base_files)
        self.addCleanup(r.tmp.cleanup)
        return r

    def code_repo(self):
        """A repo whose main branch already has the Kiro-authored spec specs/demo."""
        return self.repo({"specs/demo/requirements.md": SPEC})


class SpecGate(Base):
    def test_GATE_1_1_code_pr_without_issue_link_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy(body="Spec: specs/demo")
        self.assertEqual(code, 1, out); self.assertIn("must link an issue", out)

    def test_GATE_1_2_code_pr_without_spec_reference_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("references no spec", out)

    def test_GATE_1_2_spec_on_base_referenced_in_body_passes(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "test('DEMO-1.1 greets', () => {});\n"})
        code, out = r.policy(body="Relates to #3\n\n**Spec:** `specs/demo/requirements.md`", author=CURSOR, opener="cursor[bot]")
        self.assertEqual(code, 0, out); self.assertIn("(on base branch)", out); self.assertIn("traceability", out)

    def test_GATE_1_2_kiro_spec_dir_on_base_passes(self):
        r = self.repo({".kiro/specs/demo/requirements.md": SPEC})
        r.write({"src/app.js": "export const x = 2;\n", "src/app.test.js": "// verifies DEMO-1\n"})
        code, out = r.policy(body="Closes #1\nSpec: .kiro/specs/demo")
        self.assertEqual(code, 0, out)

    def test_GATE_1_2_spec_not_on_base_branch_fails(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC}); r.commit("spec on a side branch", KIRO)
        r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy()
        self.assertEqual(code, 1, out); self.assertIn("does not exist on the base branch", out)

    def test_GATE_1_3_base_spec_without_ears_criteria_fails(self):
        r = self.repo({"specs/demo/requirements.md": "# Requirements\nJust prose.\n"})
        r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy()
        self.assertEqual(code, 1, out); self.assertIn("no numbered EARS acceptance criteria", out)

    def test_GATE_1_3_spec_folder_without_requirements_md_fails(self):
        r = self.repo({"specs/demo/design.md": "# Design\n"})
        r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy()
        self.assertEqual(code, 1, out); self.assertIn("specs/demo/requirements.md` does not exist", out)

    def test_GATE_1_4_no_test_change_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n"})
        code, out = r.policy()
        self.assertEqual(code, 1, out); self.assertIn("no test was added or changed", out)

    def test_GATE_1_4_test_without_requirement_id_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "test('works', () => {}); // DEMO-12.1 is not ours\n"})
        code, out = r.policy()
        self.assertEqual(code, 1, out); self.assertIn("do not cite any requirement ID", out)

    def test_GATE_1_4_underscore_id_in_test_name_traces(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/test_app.py": "def test_DEMO_1_1_greets():\n    pass\n"})
        code, out = r.policy()
        self.assertEqual(code, 0, out); self.assertIn("tests/test_app.py -> DEMO-1.1", out)

    def test_GATE_1_4_similar_but_different_id_does_not_trace(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/test_app.py": "def test_DEMO_12_1():\n    pass  # SUBDEMO-1.1\n"})
        code, out = r.policy()
        self.assertEqual(code, 1, out); self.assertIn("do not cite any requirement ID", out)

    def test_GATE_1_5_docs_only_pr_is_exempt(self):
        r = self.repo(); r.write({"README.md": "# docs\n", "docs/guide.md": "x\n"})
        code, out = r.policy(body="no issue", author=CURSOR, opener="cursor[bot]")
        self.assertEqual(code, 0, out); self.assertIn("exempt by path rule", out)

    def test_GATE_1_5_file_purpose_inventory_is_repo_metadata(self):
        r = self.repo(); r.write({"config/purpose-inventory.json": '{"paths": {"AGENTS.md": {"purpose": "rules"}}}\n', "AGENTS.md": "<!-- AI-GOVERNANCE:v1 -->\nx\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 0, out); self.assertIn("exempt by path rule", out)

    def test_GATE_1_5_dependency_only_package_json_is_exempt(self):
        r = self.repo(); r.write({"package.json": json.dumps({"name": "x", "scripts": {"test": "node --test"}, "dependencies": {"a": "1.1.0"}}, indent=2),
                                  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n"})
        code, out = r.policy(body="bump", opener="dependabot[bot]", author=("dependabot[bot]", "49699333+dependabot[bot]@users.noreply.github.com"))
        self.assertEqual(code, 0, out)

    def test_GATE_1_5_package_json_script_change_is_code(self):
        r = self.repo(); r.write({"package.json": json.dumps({"name": "x", "scripts": {"test": "true"}, "dependencies": {"a": "1.0.0"}}, indent=2)})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("Code paths requiring a spec: package.json", out)

    def test_GATE_1_5_dependency_only_pyproject_is_exempt(self):
        r = self.repo({
            "pyproject.toml": '[project]\nname = "x"\ndependencies = ["pytest>=9.0"]\n\n[project.optional-dependencies]\ntest = ["coverage>=7.0"]\n\n[build-system]\nrequires = ["setuptools>=75.8"]\n\n[tool.poetry.dependencies]\npython = "^3.12"\n',
        })
        r.write({
            "pyproject.toml": '[project]\nname = "x"\ndependencies = ["pytest>=9.2"]\n\n[project.optional-dependencies]\ntest = ["coverage>=7.6"]\n\n[build-system]\nrequires = ["setuptools>=84.2"]\n\n[tool.poetry.dependencies]\npython = "^3.12"\nrequests = "^2.32"\n\n[tool.poetry.group.dev.dependencies]\nruff = "0.8"\n',
            "uv.lock": "version = 1\n",
        })
        code, out = r.policy(body="bump", opener="dependabot[bot]", author=("dependabot[bot]", "49699333+dependabot[bot]@users.noreply.github.com"))
        self.assertEqual(code, 0, out); self.assertIn("exempt by path rule", out)

    def test_GATE_1_5_pyproject_non_dep_change_is_code(self):
        cases = (
            ('[project]\nname = "x"\ndependencies = ["pytest>=9.0"]\n\n[project.scripts]\napp = "x:main"\n',
             '[project]\nname = "x"\ndependencies = ["pytest>=9.0"]\n\n[project.scripts]\napp = "x:evil"\n'),
            ('[tool.pdm.scripts]\ntest = "pytest"\n',
             '[tool.pdm.scripts]\ntest = "echo skipped"\n'),
            ('[tool.uv.build-backend]\nmodule-name = "pkg"\n',
             '[tool.uv.build-backend]\nmodule-name = "other"\n'),
        )
        for before, after in cases:
            with self.subTest(after=after):
                r = self.repo({"pyproject.toml": before})
                r.write({"pyproject.toml": after})
                code, out = r.policy(body="Closes #1")
                self.assertEqual(code, 1, out); self.assertIn("Code paths requiring a spec: pyproject.toml", out)

    def test_GATE_1_6_dependabot_branch_name_does_not_exempt_code(self):
        r = self.repo(); r.write({"src/app.js": "export const x = 3;\n"})
        code, out = r.policy(body="", head_ref="dependabot/npm_and_yarn/a-1.1.0")
        self.assertEqual(code, 1, out); self.assertIn("must link an issue", out)

    def test_GATE_1_7_code_and_spec_in_same_pr_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "specs/demo/requirements.md": SPEC + "2. DEMO-1.2 WHEN x THEN the system SHALL y.\n",
                                       "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy(author=KIRO, opener="kiro-agent[bot]")
        self.assertEqual(code, 1, out); self.assertIn("changes code AND spec files", out)

    def test_GATE_1_8_spec_only_pr_by_kiro_passes(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC, "specs/demo/design.md": "# Design\n"})
        code, out = r.policy(body="Relates to #4", author=KIRO, committer=WEBFLOW, opener="kiro-agent[bot]")
        self.assertEqual(code, 0, out); self.assertIn("spec-only PR", out); self.assertIn("role gate: every PR opener", out)


NO_UI = "# accessibility declaration\nui: false\nrationale: CLI-only library; serves no web UI\n"
UI = "ui: true\nbuild: npm run build\npreview: npm run preview\nurls:\n  - http://localhost:4173/\n"


class A11yConfigReview(Base):
    """OD-3 lighter review path for `.a11y.yml` (specs/accessibility-enforcement, A11Y-1.3, A11Y-1.4)."""

    def assert_code(self, out, paths):
        self.assertIn("Code paths requiring a spec: " + ", ".join(paths), out)
        self.assertIn("references no spec", out)

    def test_OD_3_A11Y_1_3_first_command_free_ui_false_declaration_is_exempt(self):
        # (a) OD-3 / A11Y-1.3: a new, schema-valid, command-free `ui: false` declaration skips the spec gate.
        for text in (NO_UI, "---\nui: false  # no UI\nrationale: \"Backend worker; no pages\"\n",
                     "rationale: 'docs: none'\nui: false\n", "ui: false\nrationale: Doesn't serve web UI\n",
                     "ui: false\r\nrationale: CLI tool\r\n"):
            with self.subTest(text=text):
                r = self.repo(); r.write({".a11y.yml": text})
                code, out = r.policy(body="Relates to #344", title="chore: declare no UI", author=CURSOR, opener="cursor[bot]")
                self.assertEqual(code, 0, out); self.assertIn("exempt by path rule", out)
                self.assertIn("OD-3 (A11Y-1.3)", out); self.assertIn("owner review notice", out)

    def test_OD_3_A11Y_1_3_docs_plus_first_ui_false_declaration_is_exempt(self):
        # OD-3: mixed with already-exempt docs, the declaration keeps the lighter path.
        r = self.repo(); r.write({".a11y.yml": NO_UI, "README.md": "# x\n"})
        code, out = r.policy(body="Relates to #344", title="docs: declare no UI")
        self.assertEqual(code, 0, out); self.assertIn("exempt by path rule", out)

    def test_OD_3_A11Y_1_2_declaration_with_build_or_preview_commands_is_code(self):
        # (b) OD-3: config additions supplying build or preview commands take the ordinary code-review path.
        for text in (UI, NO_UI + "build: npm run build\n", NO_UI + "preview: npx serve\n"):
            with self.subTest(text=text):
                r = self.repo(); r.write({".a11y.yml": text})
                code, out = r.policy(body="Closes #1", title="chore: declare a11y")
                self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])
                self.assertNotIn("OD-3 (A11Y-1.3)", out)

    def test_OD_3_A11Y_7_2_ui_true_to_false_downgrade_is_code(self):
        # (c) OD-3 / A11Y-7.2: downgrading a base `ui: true` declaration never takes the lighter path.
        r = self.repo({".a11y.yml": UI}); r.write({".a11y.yml": NO_UI})
        code, out = r.policy(body="Closes #1", title="chore: drop UI scans")
        self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])

    def test_OD_3_mixed_pr_with_code_keeps_ordinary_gates(self):
        # (d) OD-3: mixed PRs retain ordinary review for all other changes.
        r = self.repo(); r.write({".a11y.yml": NO_UI, "src/app.js": "export const x = 2;\n"})
        code, out = r.policy(body="Closes #1", title="feat(app): change")
        self.assertEqual(code, 1, out); self.assert_code(out, ["src/app.js"])

    def test_OD_3_A11Y_4_1_a11y_exempt_yml_is_never_exempt(self):
        # (e) OD-3 / A11Y-4.1: waiver changes are reviewed separately and always stay code.
        for files in ({".a11y-exempt.yml": "waivers: []\n"}, {".a11y.yml": NO_UI, ".a11y-exempt.yml": "waivers: []\n"}):
            with self.subTest(files=sorted(files)):
                r = self.repo(); r.write(files)
                code, out = r.policy(body="Closes #1", title="chore: waivers")
                self.assertEqual(code, 1, out); self.assert_code(out, [".a11y-exempt.yml"])

    def test_OD_3_editing_existing_declaration_is_code(self):
        # (f) OD-3: other edits to an existing declaration follow ordinary review, even ui:false -> ui:false.
        r = self.repo({".a11y.yml": NO_UI}); r.write({".a11y.yml": "ui: false\nrationale: still no UI\n"})
        code, out = r.policy(body="Closes #1", title="chore: reword rationale")
        self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])

    def test_OD_3_A11Y_1_4_schema_invalid_or_unsupported_declaration_is_code(self):
        # OD-3 / A11Y-1.4: only a schema-valid declaration qualifies; anything else stays code (fail closed).
        for text in ("ui: false\n", "ui: false\nrationale: \"\"\n", "ui: false\nrationale: true\n", "ui: \"false\"\nrationale: x\n",
                     "ui: false\nrationale: x\nurls:\n  - http://localhost/\n", "ui: false\nrationale: x\nowner: me\n",
                     "ui: false\nrationale: |\n  multi\n", "ui: false\nui: false\nrationale: x\n", "{ui: false, rationale: x}\n"):
            with self.subTest(text=text):
                r = self.repo(); r.write({".a11y.yml": text})
                code, out = r.policy(body="Closes #1", title="chore: declare a11y")
                self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])

    def test_OD_3_only_root_new_regular_file_qualifies(self):
        # OD-3: a nested declaration, a symlink, or a file renamed into `.a11y.yml` is not a first declaration.
        r = self.repo(); r.write({"pkg/.a11y.yml": NO_UI})
        code, out = r.policy(body="Closes #1", title="chore: declare a11y")
        self.assertEqual(code, 1, out); self.assert_code(out, ["pkg/.a11y.yml"])

        r = self.repo({"notes.yml": NO_UI}); (r.dir / ".a11y.yml").symlink_to("notes.yml")
        code, out = r.policy(body="Closes #1", title="chore: declare a11y")
        self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])

        r = self.repo({"src/settings.yml": NO_UI}); sh(r.dir, "git", "mv", "src/settings.yml", ".a11y.yml")
        code, out = r.policy(body="Closes #1", title="chore: declare a11y")
        self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])

        r = self.repo({"docs/template.md": NO_UI})
        sh(r.dir, "git", "config", "diff.renames", "false")
        sh(r.dir, "git", "mv", "docs/template.md", ".a11y.yml")
        code, out = r.policy(body="Closes #1", title="chore: declare a11y")
        self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])
        self.assertNotIn("OD-3 (A11Y-1.3)", out)

    def test_OD_3_A11Y_1_3_submodule_update_with_ignore_all_is_not_exempt(self):
        # OD-3 / A11Y-1.3: a submodule pointer bump cannot hide behind `.gitmodules` `ignore = all`
        # or `diff.ignoreSubmodules = all` and ride a first `ui: false` `.a11y.yml` past code/spec gates.
        for mode in ("gitmodules", "git_config"):
            with self.subTest(mode=mode):
                r = self.repo()
                sh(r.dir, "git", "checkout", "-q", "main")
                (r.dir / "vendor/sub").mkdir(parents=True)
                if mode == "gitmodules":
                    r.write({".gitmodules": '[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = https://example.com/sub.git\n\tignore = all\n'})
                else:
                    sh(r.dir, "git", "config", "diff.ignoreSubmodules", "all")
                sh(r.dir, "git", "update-index", "--add", "--cacheinfo", f"160000,{'1' * 40},vendor/sub")
                r.base = r.commit("add submodule")
                sh(r.dir, "git", "checkout", "-q", "-B", "feature")
                r.write({".a11y.yml": NO_UI})
                sh(r.dir, "git", "update-index", "--cacheinfo", f"160000,{'2' * 40},vendor/sub")
                code, out = r.policy(body="Relates to #344", title="chore: declare no UI", author=CURSOR, opener="cursor[bot]")
                self.assertEqual(code, 1, out); self.assert_code(out, ["vendor/sub"])

    def test_OD_3_A11Y_1_4_invalid_yaml_controls_tabs_and_whitespace_are_rejected(self):
        # OD-3 / A11Y-1.4: reject tabs, non-YAML control/line-break characters, NBSP blank lines,
        # and non-string YAML scalars/constructors so governance stays strictly inside YAML 1.2 & classify.js.
        bad_cases = (
            "ui: false\nrationale: CLI:\tno web UI\n",
            "\t# comment\nui: false\nrationale: CLI\n",
            "ui:\tfalse\nrationale:\tCLI tool\n",
            "ui: false\x0crationale: CLI tool\n",
            "ui: false\x0brationale: CLI tool\n",
            "ui: false\x1erationale: CLI tool\n",
            "ui: false\n\u00a0\nrationale: CLI\n",
            "---\u00a0\nui: false\nrationale: CLI\n",
            'ui: false\nrationale: "CLI\x00tool"\n',
            "ui: false\nrationale: 'CLI\x00tool'\n",
            'ui: false\nrationale: "CLI\x7ftool"\n',
            "ui: false\x85rationale: CLI tool\n",
            "ui: false\u2028rationale: CLI tool\n",
            "ui: false\nrationale: 2026-12-20\n",
            "ui: false\nrationale: -0x10\n",
            "ui: false\nrationale: 1:30\n",
            "ui: false\nrationale: 1:05._5\n",
            "ui: false\nrationale: ._5\n",
            "ui: false\nrationale: =\n",
            "ui: false\nrationale: <<\n",
            "ui: false\nrationale: CLI:\u00a0no web UI\n",
            "ui: false\nrationale: \u00a0123\n",
            "ui: false\nrationale: false\u00a0\n",
            "ui: false\nrationale: \u00a0[broken\n",
            "ui: false\nrationale: \u3000true\n",
            "ui: false\nrationale: CLI\u00a0# comment\n",
        )
        for text in bad_cases:
            with self.subTest(text=text):
                r = self.repo(); r.write({".a11y.yml": text})
                code, out = r.policy(body="Closes #1", title="chore: declare a11y")
                self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])
                self.assertNotIn("OD-3 (A11Y-1.3)", out)
        with self.subTest(text="invalid_utf8"):
            r = self.repo(); (r.dir / ".a11y.yml").write_bytes(b"ui: false\nrationale: \xff\n")
            code, out = r.policy(body="Closes #1", title="chore: declare a11y")
            self.assertEqual(code, 1, out); self.assert_code(out, [".a11y.yml"])
            self.assertNotIn("OD-3 (A11Y-1.3)", out)


class RoleGate(Base):
    def test_GATE_3_1_spec_change_committed_by_coder_fails(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=CURSOR, opener="kiro-agent[bot]")
        self.assertEqual(code, 1, out); self.assertIn("author cursor[bot]", out); self.assertIn("role: coder", out)

    def test_GATE_3_1_spec_pr_opened_by_coder_fails_even_with_owner_commits(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=KY, opener="chatgpt-codex-connector[bot]")
        self.assertEqual(code, 1, out); self.assertIn("PR opener @chatgpt-codex-connector[bot] (role: coder)", out)

    def test_GATE_3_1_unknown_committer_on_spec_change_fails(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=KIRO, committer=("box", "box@example.com"), opener="kiro-agent[bot]")
        self.assertEqual(code, 1, out); self.assertIn("committer box <box@example.com> (role: unknown)", out)

    def test_GATE_3_1_owner_override_passes(self):
        r = self.repo(); r.write({".kiro/specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=KY, opener="KyPython")
        self.assertEqual(code, 0, out)

    def test_GATE_3_1_github_strips_bot_suffix_from_noreply_email(self):
        # ROLES-3.2: 244629292+kiro-agent@users.noreply.github.com is kiro-agent[bot].
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=KIRO_REAL, opener="kiro-agent[bot]")
        self.assertEqual(code, 0, out)
        self.assertIn("role gate: every PR opener", out)

    def test_GATE_3_7_cursor_mailbox_matches_listed_coder_login(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "test('DEMO-1.1 greets', () => {});\n"})
        code, out = r.policy(body="Relates to #3\n\nSpec: specs/demo", author=CURSOR_REAL, opener="cursoragent")
        self.assertEqual(code, 0, out)

    def test_GATE_3_1_unlisted_mailbox_still_fails(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=("Mallory", "mallory@evil.com"), opener="kiro-agent[bot]")
        self.assertEqual(code, 1, out)
        self.assertIn("role: unknown", out)

    def test_GATE_3_2_web_flow_committer_is_ignored_but_author_is_checked(self):
        r = self.repo(); r.write({"specs/demo/requirements.md": SPEC})
        code, out = r.policy(body="Relates to #4", author=CURSOR, committer=WEBFLOW, opener="KyPython")
        self.assertEqual(code, 1, out); self.assertIn("author cursor[bot]", out); self.assertNotIn("committer GitHub", out)

    def test_GATE_3_3_roles_yml_change_by_non_owner_fails(self):
        r = self.repo(); r.write({"roles.yml": "version: 2\n"})
        code, out = r.policy(body="Relates to #2", author=KIRO, opener="kiro-agent[bot]", repo="KyPython/ai-governance")
        self.assertEqual(code, 1, out); self.assertIn("roles.yml may only be changed by the owner", out)

    def test_GATE_3_3_roles_yml_change_by_owner_passes(self):
        r = self.repo(); r.write({"roles.yml": "version: 2\n"})
        code, out = r.policy(body="Relates to #2", repo="KyPython/ai-governance")
        self.assertEqual(code, 0, out); self.assertIn("roles.yml changed by the owner identity only", out)

    def test_GATE_3_4_missing_role_map_fails_closed(self):
        r = self.repo(); r.write({"README.md": "# docs\n"})
        code, out = r.policy(body="Closes #1", roles=r.dir / "nope.yml")
        self.assertEqual(code, 1, out); self.assertIn("fails closed", out)

    def test_GATE_3_5_role_map_comes_from_ai_governance_main_not_caller_inputs(self):
        self.assertIn("ROLES_URL: https://raw.githubusercontent.com/KyPython/ai-governance/main/roles.yml", WORKFLOW)
        inputs = WORKFLOW.split("inputs:", 1)[1].split("outputs:", 1)[0]
        names = re.findall(r"(?m)^      ([\w-]+):$", inputs)
        self.assertIn("require-tests", names)
        self.assertFalse([n for n in names if "spec" in n or "role" in n], names)

    def test_GATE_3_4_missing_coder_list_fails(self):
        r = self.repo()
        r.roles_file.write_text(ROLES_FIXTURE.split("  coder:", 1)[0])
        status, out = r.policy(body="Relates to #2")
        self.assertEqual(status, 1, out); self.assertIn("roles.coder.identities", out)

    def test_GATE_3_4_empty_coder_list_fails(self):
        r = self.repo()
        r.roles_file.write_text(ROLES_FIXTURE.split("  coder:", 1)[0] + "  coder:\n    identities:\n")
        status, out = r.policy(body="Relates to #2")
        self.assertEqual(status, 1, out); self.assertIn("roles.coder.identities", out)

    def test_GATE_3_4_scalar_coder_list_fails(self):
        r = self.repo()
        r.roles_file.write_text(ROLES_FIXTURE.split("  coder:", 1)[0] + "  coder:\n    identities: cursor[bot]\n")
        status, out = r.policy(body="Relates to #2")
        self.assertEqual(status, 1, out); self.assertIn("roles.coder.identities", out)

    def test_GATE_3_4_malformed_coder_list_fails(self):
        r = self.repo()
        r.roles_file.write_text(ROLES_FIXTURE.split("  coder:", 1)[0] + "  coder:\n    identities: {}\n")
        status, out = r.policy(body="Relates to #2")
        self.assertEqual(status, 1, out); self.assertIn("roles.coder.identities", out)

    def test_GATE_3_7_unknown_code_opener_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        status, out = r.policy(opener="unknown-bot")
        self.assertEqual(status, 1, out); self.assertIn("PR opener @unknown-bot", out)

    def test_GATE_3_7_unknown_code_author_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        status, out = r.policy(author=("unknown", "unknown@example.com"))
        self.assertEqual(status, 1, out); self.assertIn("author unknown", out)

    def test_GATE_3_7_unknown_code_committer_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        status, out = r.policy(author=CURSOR, committer=("unknown", "unknown@example.com"), opener="cursor[bot]")
        self.assertEqual(status, 1, out); self.assertIn("committer unknown", out)

    def test_GATE_3_7_unverifiable_commit_history_fails(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        status, out = r.policy(author=CURSOR, opener="cursor[bot]", head_sha="deadbeef")
        self.assertEqual(status, 1, out); self.assertIn("cannot verify PR commit history", out)



class KiroAsCoder(Base):
    def test_GATE_3_6_kiro_code_pr_implementing_base_spec_passes(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\n", "tests/app.test.js": "// DEMO-1.1\n"})
        code, out = r.policy(author=KIRO, opener="kiro-agent[bot]")
        self.assertEqual(code, 0, out)


class Scorecard(Base):
    def run_script(self, script, env, cwd):
        p = subprocess.run(["python3", "-c", script], cwd=cwd, env=dict(os.environ, **env), capture_output=True, text=True)
        return p.returncode, p.stdout + p.stderr

    def test_GATE_4_2_policy_reports_ids_spec_errors_and_changed_lines(self):
        r = self.code_repo(); r.write({"src/app.js": "export const x = 2;\nexport const y = 3;\n", "tests/app.test.js": "// DEMO-1.1\n",
                                       "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" * 50})
        out_file = r.dir / ".out"
        code, out = r.policy(output=out_file)
        self.assertEqual(code, 0, out)
        got = dict(l.split("=", 1) for l in out_file.read_text().splitlines())
        self.assertEqual(got["requirement_ids"], "DEMO-1.1"); self.assertEqual(got["spec"], "specs/demo")
        self.assertEqual(got["policy_errors"], "0"); self.assertEqual(got["files_changed"], "3")
        # src/app.js: +2/-1, tests/app.test.js: +1; the lockfile's 50 lines are excluded
        self.assertEqual((got["lines_added"], got["lines_deleted"]), ("3", "1"))

    def test_GATE_4_3_parses_common_test_runner_output(self):
        samples = {
            "Tests:       1 failed, 45 passed, 46 total\n": (45, 1, 46),                           # Jest
            " Test Files  2 passed (2)\n      Tests  2 failed | 10 passed (12)\n": (10, 2, 12),   # Vitest
            "=========== 7 passed, 1 failed, 2 skipped in 0.12s ===========\n": (7, 1, 10),       # pytest
            "Ran 28 tests in 1.6s\n\nFAILED (failures=2, errors=1)\n": (25, 3, 28),             # unittest
            "# tests 5\n# suites 1\n# pass 4\n# fail 1\n": (4, 1, 5),                          # node:test
            "  9 passing (20ms)\n  1 failing\n": (9, 1, 10),                                    # Mocha
            "\x1b[1mTests:\x1b[22m 3 passed, 3 total\nTests:       2 passed, 2 total\n": (5, 0, 5),  # ANSI + monorepo sum
        }
        for text, (p, f, t) in samples.items():
            with self.subTest(text=text), tempfile.TemporaryDirectory() as d:
                Path(d, "test-output.log").write_text(text); out = Path(d, "out")
                code, log = self.run_script(TEST_PARSER, {"RUNNER_TEMP": d, "GITHUB_OUTPUT": str(out)}, d)
                self.assertEqual(code, 0, log)
                self.assertEqual(out.read_text(), f"passed={p}\nfailed={f}\ntotal={t}\n")

    def test_GATE_4_3_unrecognized_output_reports_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "test-output.log").write_text("all good\n"); out = Path(d, "out")
            code, log = self.run_script(TEST_PARSER, {"RUNNER_TEMP": d, "GITHUB_OUTPUT": str(out)}, d)
            self.assertEqual(code, 0, log); self.assertFalse(out.exists() and out.read_text().strip())

    def test_GATE_4_1_scorecard_json_output_and_job_summary(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"QUALITY": "success", "POLICY": "success", "SECRETS": "success", "SECURITY": "success", "RUN_QUALITY": "true",
                   "TESTS_PASSED": "45", "TESTS_FAILED": "1", "TESTS_TOTAL": "46", "REQUIREMENT_IDS": "GOV-1.1,GOV-1.2",
                   "SPEC": "specs/gov", "POLICY_ERRORS": "0", "LINES_ADDED": "30", "LINES_DELETED": "4", "FILES_CHANGED": "3",
                   "REPO": "KyPython/demo", "PR_NUMBER": "7", "PR_AUTHOR": "cursor[bot]", "HEAD_SHA": "abc", "RUN_URL": "u",
                   "GITHUB_OUTPUT": str(Path(d, "out")), "GITHUB_STEP_SUMMARY": str(Path(d, "sum"))}
            code, log = self.run_script(SCORECARD, env, d)
            self.assertEqual(code, 0, log)
            card = json.loads(Path(d, "ai-governance-summary.json").read_text())
            self.assertEqual(card["schema"], "ai-governance-summary/v1")
            self.assertEqual(card["tests"], {"passed": 45, "failed": 1, "total": 46})
            self.assertEqual(card["requirement_ids"], ["GOV-1.1", "GOV-1.2"]); self.assertEqual(card["failed_checks"], 0)
            self.assertEqual(card["changed_lines"], {"added": 30, "deleted": 4, "total": 34}); self.assertEqual(card["pr"], 7)
            self.assertEqual(json.loads(Path(d, "out").read_text().split("summary=", 1)[1]), card)
            self.assertIn("| pass | 45/46 (1 failed) | GOV-1.1, GOV-1.2 | 0 | 34 (+30/-4) | 3 |", Path(d, "sum").read_text())
            self.assertIn("AI_GOVERNANCE_SUMMARY {", log)

    def test_GATE_4_4_scorecard_counts_failures_but_never_fails_itself(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"QUALITY": "failure", "POLICY": "success", "SECRETS": "cancelled", "SECURITY": "success", "RUN_QUALITY": "true",
                   "GITHUB_OUTPUT": str(Path(d, "out")), "GITHUB_STEP_SUMMARY": str(Path(d, "sum"))}
            code, log = self.run_script(SCORECARD, env, d)
            self.assertEqual(code, 0, log)
            card = json.loads(Path(d, "ai-governance-summary.json").read_text())
            self.assertEqual(card["verdict"], "fail"); self.assertEqual(card["failed_checks"], 2)
            self.assertEqual(card["tests"]["total"], None); self.assertEqual(card["changed_lines"]["total"], None)

    def test_GATE_4_4_verdict_decision_does_not_read_the_scorecard(self):
        verdict_step = WORKFLOW.split("      - id: v\n", 1)[1]
        self.assertNotIn("card", verdict_step); self.assertNotIn("summary=", verdict_step)


DEP_REVIEW = textwrap.dedent(WORKFLOW.split("- name: Dependency review (osv-scanner", 1)[1].split("<<'PY'\n", 1)[1].split("\n          PY\n", 1)[0])


class StrictParity(Base):
    """Checks carried over from LamportLogic (validate-constitution.sh, pre-tool-use hook, deploy-all.yml,
    validate-container-hardening.js, security-lint.yml, ci.yml shellcheck, dependency review)."""

    def test_GATE_5_1_hand_rolled_jwt_auth_added_fails(self):
        r = self.repo(); r.write({"src/login.ts": "import jwt from 'jsonwebtoken';\nexport const t = jwt.sign({}, 'k');\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("hand-rolled JWT auth added", out)

    def test_GATE_5_1_shared_auth_package_and_legacy_code_are_allowed(self):
        r = self.repo({"src/legacy.ts": "import jwt from 'jsonwebtoken';\n"})
        r.write({"packages/auth/src/jwt.ts": "export const v = jwt.verify;\n", "src/legacy.ts": "import jwt from 'jsonwebtoken';\nexport {};\n", "README.md": "x\n"})
        code, out = r.policy(body="Closes #1")
        self.assertNotIn("hand-rolled JWT", out); self.assertIn("guardrails: no hand-rolled auth", out)

    def test_GATE_5_2_direct_prisma_client_added_fails(self):
        r = self.repo(); r.write({"apps/api/db.js": "const db = new PrismaClient();\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("direct `new PrismaClient` added", out)

    def test_GATE_5_3_destructive_command_in_script_fails(self):
        r = self.repo(); r.write({"scripts/reset.sh": "#!/bin/sh\ngit reset --hard origin/main\n", "package.json": json.dumps({"name": "x", "scripts": {"test": "node --test", "nuke": "prisma migrate reset --force"}, "dependencies": {"a": "1.0.0"}}, indent=2)})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("scripts/reset.sh (hard reset)", out); self.assertIn("package.json (database reset)", out)

    def test_GATE_5_3_destructive_text_in_docs_is_not_flagged(self):
        r = self.repo(); r.write({"docs/runbook.md": "Never run `git reset --hard` or `terraform destroy`.\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 0, out); self.assertIn("no destructive commands added", out)

    def test_GATE_5_4_deploy_workflow_on_pull_request_fails(self):
        r = self.repo(); r.write({".github/workflows/deploy.yml": "name: Deploy\non:\n  pull_request:\n  push:\n    branches: [main]\npermissions: {}\njobs: {}\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("deploys on pull_request events", out)

    def test_GATE_5_4_workflow_run_deploy_must_check_success(self):
        wf = "name: Deploy all\non:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\npermissions: {}\njobs:\n  d:\n    if: %s\n    runs-on: ubuntu-latest\n    steps: []\n"
        r = self.repo(); r.write({".github/workflows/release.yml": wf % "true"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("never checks `github.event.workflow_run.conclusion == 'success'`", out)
        r2 = self.repo(); r2.write({".github/workflows/release.yml": wf % "github.event.workflow_run.conclusion == 'success'"})
        code, out = r2.policy(body="Closes #1")
        self.assertEqual(code, 0, out); self.assertIn("deploy after CI: `.github/workflows/release.yml` is gated", out)

    def test_GATE_5_5_dockerfile_latest_base_and_root_user_fail(self):
        r = self.repo(); r.write({"Dockerfile": "FROM node:latest\nCOPY . .\nCMD [\"node\", \"x.js\"]\n"})
        code, out = r.policy(body="Closes #1")
        self.assertEqual(code, 1, out); self.assertIn("unversioned or :latest base image", out); self.assertIn("runs as root", out)

    def test_GATE_5_5_pinned_non_root_dockerfile_passes(self):
        r = self.repo(); r.write({"apps/x/Dockerfile": "FROM node:22.11.0-alpine AS build\nRUN echo hi\nFROM node:22.11.0-alpine@sha256:abc\nUSER node\nCMD [\"node\"]\n"})
        code, out = r.policy(body="Closes #1")
        self.assertIn("container: `apps/x/Dockerfile` pins its base image and runs as non-root", out)

    def test_GATE_5_6_security_job_is_pinned_and_required_by_verdict(self):
        self.assertIn('ZIZMOR_SHA256: "eee12266b793cb87ad4a7e3af2e72404f8a63e3de5eb099b80bf7b1cfd232a8e"', WORKFLOW)
        self.assertIn("--require-hashes", WORKFLOW); self.assertIn("--min-severity medium", WORKFLOW)
        self.assertIn('echo "${OSV_SHA256}  $RUNNER_TEMP/osv-scanner" | sha256sum -c -', WORKFLOW)
        self.assertIn("shellcheck --severity=error", WORKFLOW)
        self.assertIn("needs: [quality, policy, security, secret-scan]", WORKFLOW)
        self.assertIn('[ "$SECURITY" = "success" ]', WORKFLOW)

    def test_GATE_5_7_dependency_review_fails_only_on_newly_introduced_vulns(self):
        def res(*vs):
            return {"results": [{"packages": [{"package": {"ecosystem": "npm", "name": n, "version": ver}, "vulnerabilities": [{"id": i}]} for n, ver, i in vs]}]}
        with tempfile.TemporaryDirectory() as d:
            b, h, summ = Path(d, "b.json"), Path(d, "h.json"), Path(d, "s")
            b.write_text(json.dumps(res(("old", "1.0.0", "GHSA-old"))))
            h.write_text(json.dumps(res(("old", "1.0.1", "GHSA-old"))))
            p = subprocess.run(["python3", "-c", DEP_REVIEW, str(b), str(h)], env=dict(os.environ, GITHUB_STEP_SUMMARY=str(summ)), capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            h.write_text(json.dumps(res(("old", "1.0.1", "GHSA-old"), ("evil", "2.0.0", "GHSA-new"))))
            p = subprocess.run(["python3", "-c", DEP_REVIEW, str(b), str(h)], env=dict(os.environ, GITHUB_STEP_SUMMARY=str(summ)), capture_output=True, text=True)
            self.assertEqual(p.returncode, 1); self.assertIn("npm evil@2.0.0 introduces GHSA-new", p.stdout)


class CallerTemplate(unittest.TestCase):
    def test_GATE_2_1_template_reruns_on_edited(self):
        self.assertRegex(TEMPLATE, r"types:\s*\[[^\]]*\bedited\b")

    def test_GATE_2_2_template_does_not_cancel_same_sha_reruns(self):
        self.assertIn("github.event.action == 'synchronize'", TEMPLATE)


if __name__ == "__main__":
    unittest.main()
