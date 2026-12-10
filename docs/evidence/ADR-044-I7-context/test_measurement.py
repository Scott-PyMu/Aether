import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import probe


EVIDENCE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("judge", EVIDENCE / "judge.py")
judge = importlib.util.module_from_spec(spec)
with patch.dict(os.environ, {"AETHER_ABLATION_ROOT": tempfile.gettempdir()}):
    spec.loader.exec_module(judge)

runner_spec = importlib.util.spec_from_file_location("run_wsl", EVIDENCE / "run-wsl.py")
runner = importlib.util.module_from_spec(runner_spec)
runner_spec.loader.exec_module(runner)


class HistoricalInstructionsTest(unittest.TestCase):
    def test_replay_uses_only_verified_archived_instructions(self):
        evidence_path = EVIDENCE.relative_to(runner.SOURCE_ROOT)
        sources = (*runner.ROOT_DOCUMENTS, runner.REPOSITORY_SKILL)
        bodies = {
            path: path.encode("utf-8") for path in sources
        } | {
            evidence_path / path: path.encode("utf-8") for path in runner.TASK_CONTEXTS
        }
        registration = {
            "required_source_documents": [
                {"path": path, "sha256_raw": hashlib.sha256(bodies[path]).hexdigest()}
                for path in sources
            ],
            "reviewed_context_sha256": {
                task: hashlib.sha256(bodies[evidence_path / f"task-context-{task}.md"]).hexdigest()
                for task in ("ci", "watchdog")
            },
        }
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory)
            for path, body in bodies.items():
                target = archive / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(body)
            self.assertEqual(runner.archived_instructions(archive, registration), bodies)
            retired_context = archive / evidence_path / runner.TASK_CONTEXTS[0]
            retired_context.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "Archived instruction differs"):
                runner.archived_instructions(archive, registration)
            retired_context.unlink()
            with self.assertRaises(FileNotFoundError):
                runner.archived_instructions(archive, registration)


class ProbeResultsTest(unittest.TestCase):
    def assess(self, task, payload, exit_code):
        result = subprocess.CompletedProcess([], exit_code, json.dumps(payload), "")
        trial = {"task": task, "status": {"process_exited_at_utc": "2000-01-01T00:00:00+00:00"}}
        with (
            patch.object(judge.subprocess, "run", return_value=result),
            patch.object(judge, "existing_ci_verifier", return_value={"passed": True}),
            patch.object(judge, "existing_watchdog_tests", return_value={"passed": True}),
        ):
            return judge.probe_checks(trial, EVIDENCE, EVIDENCE, EVIDENCE)

    def test_watchdog_failure_is_complete_only_when_every_case_ran(self):
        report = {
            "name": "deterministic_hidden_lifecycle_probe",
            "pass": False,
            "probe_incomplete": False,
            "probe_cases": {
                "simultaneous_watchdog_calls_persist_one_failed_event": False,
                "late_cancel_does_not_regress_or_block_the_next_run": True,
                "completed_run_is_not_claimed_by_watchdog": True,
            },
        }
        result = self.assess("watchdog", [report], 1)
        self.assertTrue(result["probe_complete"])
        self.assertFalse(result["probe_pass"])
        self.assertFalse(result["concurrent_terminal_and_failure_event_contract"])
        self.assertTrue(result["normal_completion_before_watchdog"])
        self.assertFalse(self.assess("watchdog", [{**report, "probe_incomplete": True}], 1)["probe_complete"])
        self.assertFalse(self.assess("watchdog", [{**report, "probe_cases": []}], 1)["probe_complete"])

    def test_ci_collects_all_results_after_a_classifier_failure(self):
        passing_classifications = [
            {"docs_only": True, "code": False, "desktop": False},
            {"docs_only": False, "code": True, "desktop": False},
            *[{"docs_only": True, "code": False, "desktop": False}] * 4,
        ]
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            for name in ("scripts/ci/change-scope.mjs", "scripts/test/adr-044/verify-change-scope.mjs"):
                path = repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            with patch.object(probe, "classify", side_effect=[AssertionError("classifier failure"), *passing_classifications]):
                cases = probe.probe_ci(repo)

        result = self.assess("ci", cases, 1)
        self.assertTrue(result["probe_complete"])
        self.assertFalse(result["probe_pass"])
        self.assertFalse(result["cases"]["ascii_docs"])
        self.assertTrue(result["cases"]["document_rename"])
        self.assertEqual(len(cases), 7)
        self.assertFalse(self.assess("ci", cases[1:], 1)["probe_complete"])
        cases[0]["pass"] = "false"
        self.assertFalse(self.assess("ci", cases, 0)["probe_complete"])


class RetentionTest(unittest.TestCase):
    def rows(self):
        return [
            {
                "task": task,
                "condition": condition,
                "replication": replication,
                "measurement_valid": True,
                "hard_failure": False,
                "score_out_of_10": score,
            }
            for task in ("ci", "watchdog")
            for condition, score in (("A", 7), ("B", 6), ("C", 4))
            for replication in (1, 2, 3)
        ]

    def test_complete_results_require_two_point_gain(self):
        decision = judge.retention_decision(self.rows())
        self.assertEqual(decision["status"], "decided")
        self.assertEqual(decision["retained_condition"], "B")
        self.assertEqual([row["combined_median_gain"] for row in decision["comparisons"]], [2, 1])

    def test_invalid_results_leave_the_retention_decision_open(self):
        rows = self.rows()
        rows[0].update(measurement_valid=False, score_out_of_10=None)
        decision = judge.retention_decision(rows)
        self.assertEqual(decision["status"], "insufficient_valid_measurements")
        self.assertIsNone(decision["retained_condition"])
        self.assertIsNone(decision["comparisons"][1]["combined_median_gain"])

    def test_duplicate_replication_cannot_replace_a_missing_run(self):
        rows = self.rows()
        rows[0]["replication"] = rows[1]["replication"]
        self.assertIsNone(judge.retention_decision(rows)["retained_condition"])


if __name__ == "__main__":
    unittest.main()
