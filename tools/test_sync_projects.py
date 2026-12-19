from pathlib import Path
from types import SimpleNamespace
import tomllib
import unittest
from unittest.mock import patch

import sync_projects as sync


class SyncProjectsTest(unittest.TestCase):
    def setUp(self):
        with Path(__file__).with_name("sources.example.toml").open("rb") as sample:
            self.config = tomllib.load(sample)

    def test_routes_never_share_a_destination_project(self):
        self.assertEqual(len(sync.routes(self.config)), 3)
        mappings = self.config["mapping"]
        mappings[1]["destination"] = mappings[0]["destination"]
        with self.assertRaisesRegex(ValueError, "Multiple mappings"):
            sync.routes(self.config)

    def test_preview_requires_only_source_credentials(self):
        route = sync.routes(self.config)[0]
        with patch.dict(sync.os.environ, {"WANDB_A_API_KEY": "test-source"}, clear=True):
            with patch.object(sync.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
                result = sync.migrate_wandb("wandb-migrate", route, self.config["destination"], Path("unused"), False)
        self.assertEqual(result, 0)
        self.assertEqual(run.call_args.args[0], ["wandb-migrate", "inventory", "source-team/training", "--runs-limit", "1"])
        self.assertEqual(run.call_args.kwargs["env"]["WANDB_API_KEY"], "test-source")
        self.assertNotIn("WANDB_DST_API_KEY", run.call_args.kwargs["env"])

    def test_scalar_history_preserves_sparse_metrics_by_step(self):
        class Catalog(list):
            def wrapper(self):
                return SimpleNamespace(ok=True)

        class Run:
            run_id = "example"

            def series(self, *, metric_type, metric_class):
                return Catalog([SimpleNamespace(key="loss" if metric_class == "CUSTOM" else "gpu")])

            def metrics(self, *, keys, all):
                assert all
                return {"list": [
                    {"key": key, "metrics": [{"step": 7 if key == "gpu" else 3, "value": 1.5}]}
                    for key in keys
                ]}

        self.assertEqual(sync.scalar_history(Run()), [(3, {"loss": 1.5}), (7, {"gpu": 1.5})])

        with patch.object(Run, "metrics", return_value={"list": []}):
            with self.assertRaisesRegex(ValueError, "Incomplete SwanLab scalar export"):
                sync.scalar_history(Run())
