"""Copy explicitly mapped projects into the local W&B server."""

import argparse
import fcntl
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path
from urllib.parse import urlsplit


PROJECT = re.compile(r"[^/\s]+/[^/\s]+")
ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
ORIGIN_KEY = "paseo_sync_origin"


def project_path(value):
    if not isinstance(value, str) or not PROJECT.fullmatch(value):
        raise ValueError("Project paths must be entity/project")
    return value


def base_url(value):
    parts = urlsplit(value)
    if parts.scheme not in ("http", "https") or not parts.hostname or any(
        (parts.username, parts.password, parts.query, parts.fragment)
    ):
        raise ValueError("Data sources require an HTTP(S) base URL without credentials")
    return value.rstrip("/")


def credential(settings):
    name = settings["key_env"]
    if not ENV_NAME.fullmatch(name):
        raise ValueError("key_env must name an environment variable")
    value = os.environ.get(name, "").strip()
    if not value:
        raise ValueError(f"Missing credential environment variable: {name}")
    return value


def routes(config):
    target = base_url(config["destination"]["url"])
    assigned = set()
    result = []
    for route in config["mapping"]:
        source = config["source"][route["source"]]
        source_url = base_url(source["url"])
        if urlsplit(source_url).hostname == urlsplit(target).hostname and urlsplit(source_url).port == urlsplit(target).port:
            raise ValueError("Source and destination must be separate instances")
        source_path = project_path(route["project"])
        target_path = project_path(route["destination"])
        if target_path in assigned:
            raise ValueError(f"Multiple mappings use {target_path}; give each source its own destination project")
        assigned.add(target_path)
        kind = source["kind"]
        if kind not in ("wandb", "swanlab"):
            raise ValueError(f"Unsupported source kind: {kind}")
        result.append((source, source_url, source_path, target_path))
    return result


def migrate_wandb(migrate, route, destination, bundle, apply):
    source, source_url, source_path, target_path = route
    env = {
        **os.environ,
        "WANDB_SRC_BASE_URL": source_url,
        "WANDB_SRC_API_KEY": credential(source),
    }
    if not apply:
        env["WANDB_BASE_URL"] = env["WANDB_SRC_BASE_URL"]
        env["WANDB_API_KEY"] = env["WANDB_SRC_API_KEY"]
        return subprocess.run([migrate, "inventory", source_path, "--runs-limit", "1"], env=env, check=False).returncode

    env["WANDB_DST_BASE_URL"] = base_url(destination["url"])
    env["WANDB_DST_API_KEY"] = credential(destination)
    argv = [migrate, "migrate", source_path, target_path, "--out", str(bundle), "--run-files", "all", "--verify"]
    return subprocess.run(argv, env=env, check=False).returncode


def scalar_history(run):
    rows = {}
    for metric_class in ("CUSTOM", "SYSTEM"):
        series_catalog = run.series(metric_type="SCALAR", metric_class=metric_class)
        keys = sorted({entry.key for entry in series_catalog})
        if not series_catalog.wrapper().ok:
            raise ValueError(f"Cannot enumerate {metric_class} metrics for {run.run_id}")
        for start in range(0, len(keys), 12):
            wanted = keys[start : start + 12]
            data = run.metrics(keys=wanted, all=True)["list"]
            series = {item["key"]: item["metrics"] for item in data}
            if set(series) != set(wanted) or any(not values for values in series.values()):
                raise ValueError(f"Incomplete SwanLab scalar export for {run.run_id}")
            for key, values in series.items():
                for point in values:
                    step = point.get("step", point.get("index"))
                    if type(step) not in (int, float) or not math.isfinite(step) or step < 0 or int(step) != step:
                        raise ValueError(f"Invalid source step in {run.run_id}, metric {key}")
                    value = point.get("value", point.get("data"))
                    if type(value) not in (int, float) or not math.isfinite(value):
                        continue
                    if key.startswith("_"):
                        raise ValueError(f"Source metric uses a reserved W&B key: {key}")
                    row = rows.setdefault(int(step), {})
                    if key in row and row[key] != value:
                        raise ValueError(f"Conflicting values in {run.run_id}, metric {key}, step {step}")
                    row[key] = value
    return sorted(rows.items())


def sync_swanlab(route, destination, apply):
    import swanlab

    source, source_url, source_path, target_path = route
    source_api = swanlab.Api(host=source_url, api_key=credential(source))
    project = source_api.project(source_path)
    if not project.wrapper().ok or not project.project_id or project.path != source_path:
        raise ValueError(f"Cannot read SwanLab project {source_path}")
    runs = project.runs_get(size=1) if not apply else project.runs_get(all=True)
    if not apply:
        preview = next(iter(runs), None)
        if not runs.wrapper().ok:
            raise ValueError(f"Cannot list SwanLab runs for {source_path}")
        print(f"SwanLab project readable: {source_path}. Latest run present: {preview is not None}")
        return 0

    import wandb
    from wandb.apis.public import RunNotFoundError

    target_url = base_url(destination["url"])
    target_key = credential(destination)
    target_api = wandb.Api(overrides={"base_url": target_url}, api_key=target_key)
    entity, project_name = target_path.split("/")
    for run in runs:
        state = run.state.upper()
        if state not in {"FINISHED", "CRASHED", "ABORTED"}:
            continue
        if not run.run_id:
            raise ValueError(f"SwanLab experiment is missing an ID in {source_path}")
        origin = {"kind": "swanlab", "url": source_url, "project": source_path, "id": run.run_id}
        target_id = hashlib.sha256(json.dumps(origin, sort_keys=True).encode()).hexdigest()[:24]
        target_run_path = f"{target_path}/{target_id}"
        try:
            existing = target_api.run(target_run_path)
        except RunNotFoundError:
            existing = None
        if existing is not None:
            if existing.config.get(ORIGIN_KEY) != origin:
                raise ValueError(f"Destination run {target_run_path} already belongs to a different source")
            if existing.summary.get("paseo_sync_complete") is True:
                continue

        history = scalar_history(run)
        config = dict(run.profile.get("config") or {})
        if ORIGIN_KEY in config:
            raise ValueError(f"SwanLab config already contains {ORIGIN_KEY}")
        config.update({ORIGIN_KEY: origin, "paseo_source_state": state, "paseo_source_created_at": run.created_at})
        # A resumed SDK run reports the next writable history step.
        run_settings = wandb.Settings(base_url=target_url, api_key=target_key, console="off", mode="online")
        with wandb.init(
            entity=entity, project=project_name, id=target_id, resume="must" if existing else "never",
            name=run.name, group=run.group or None, job_type=run.job_type or None,
            tags=[label["name"] for label in run.labels if label.get("name")],
            notes=run.description, config=config, settings=run_settings,
        ) as writer:
            first_step = writer.step
            for step, row in history:
                if step >= first_step:
                    writer.log(row, step=step, commit=True)
            writer.finish(exit_code=0 if state == "FINISHED" else 1)
        # Set completion only after the upload closes and the destination exposes its final step.
        target_api.flush()
        saved = target_api.run(target_run_path)
        if history and getattr(saved, "lastHistoryStep", None) != history[-1][0]:
            raise ValueError(f"Destination did not confirm the last history step for {target_run_path}")
        saved.summary["paseo_sync_complete"] = True
        saved.summary.update()
        print(f"Imported {source_path}/{run.run_id} -> {target_run_path}", flush=True)
    if not runs.wrapper().ok:
        raise ValueError(f"Cannot list all SwanLab runs for {source_path}")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("--state-dir", required=True, type=Path)
    parser.add_argument("--migrate", default="wandb-migrate", help="Path to the official wandb-migrate executable")
    parser.add_argument("--apply", action="store_true", help="Write mapped runs to the destination")
    args = parser.parse_args()

    with args.config.open("rb") as file:
        config = tomllib.load(file)
    mapping = routes(config)
    destination = config["destination"]
    if args.apply:
        credential(destination)
    os.umask(0o077)
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    failed = False
    with (args.state_dir / "sync.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for route in mapping:
            source, source_url, source_path, target_path = route
            print(f"{source['kind']} {source_path} -> {target_path}", flush=True)
            digest = hashlib.sha256(json.dumps([source_url, source_path, base_url(destination["url"]), target_path]).encode()).hexdigest()
            try:
                if source["kind"] == "wandb":
                    code = migrate_wandb(args.migrate, route, destination, args.state_dir / digest, args.apply)
                else:
                    code = sync_swanlab(route, destination, args.apply)
                if code:
                    print(f"{source_path}: tool exited {code}", file=sys.stderr)
                    failed = True
            except (OSError, ValueError, KeyError) as error:
                print(f"{source_path}: {error}", file=sys.stderr)
                failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
