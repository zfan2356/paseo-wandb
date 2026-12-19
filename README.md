# paseo-wandb

A [Paseo](https://paseo.sh) plugin for watching Weights & Biases runs live: active runs in the sidebar, charts, comparison, logs, and reports in tabs beside the agent that started them. See [OVERVIEW.md](OVERVIEW.md) for what it does and what it reads and sends.

This fork adds project subscriptions, project-name and group-name search, and representative runs for distributed training. The changes are based on Frostbyrne's v0.2.2 release and dated December 19, 2026.

Open **Subscriptions** from the sidebar's W&B popover and select the projects to follow. Run changes within each project are combined into one in-app toast per refresh. In **Details**, search for a project by name, then filter its runs by group name. Use **Show all ranks** to inspect individual distributed reporters.

Run `npm ci` and `npm run typecheck` to validate changes. For a local directory installation, run `paseo plugin reload <plugin-id>` after edits.

## Import external projects into a local W&B server

Open **W&B Local** from the existing W&B sidebar popover or the Command Center to browse the instance in the native Runs and Reports screens. On the Paseo daemon host, `wandb-local-url` in the daemon home specifies the instance URL. Add the instance's API key in `wandb-local.key` in that directory, readable only by the daemon user. The screen checks connectivity and authentication and supports retrying after the key is configured. **Current runs** opens the existing W&B connection.

Use [`tools/sources.example.toml`](tools/sources.example.toml) to map each external project to its own project on the local W&B server. Provide API keys through the named environment variables. The destination team must exist. Run the importer first in its default inspection mode. Add `--apply` to copy into the destination.

```bash
python tools/sync_projects.py sources.toml --state-dir /data/wandb-sync --migrate /path/to/wandb-migrate
```

The importer uses the official W&B Migrate CLI for W&B sources. Keep the bundle directory to resume or verify the same migration. For SwanLab, install `swanlab==0.10.7` and `wandb==0.31.3` in the importer's Python 3.12 environment. SwanLab imports completed experiments and their scalar training and system history, config, group, tags, and source metadata. The generated W&B run ID is stable across attempts. Imported SwanLab metrics retain their original steps. SwanLab media, logs, and the source's exact run state are unavailable as native W&B objects through this importer.

W&B Migrate copies project snapshots and supports resuming an interrupted import. It does not copy saved workspaces and is not a live mirror of active runs. Treat each W&B mapping as a migration; retain the source project while verifying its destination representation.

Licensed under the GNU General Public License v3.0 or later; see [LICENSE](LICENSE).
