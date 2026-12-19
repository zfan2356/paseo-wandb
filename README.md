# paseo-wandb

A [Paseo](https://paseo.sh) plugin for watching Weights & Biases runs live: active runs in the sidebar, charts, comparison, logs, and reports in tabs beside the agent that started them. See [OVERVIEW.md](OVERVIEW.md) for what it does and what it reads and sends.

This fork adds project subscriptions, project-name and group-name search, and representative runs for distributed training. The changes are based on Frostbyrne's v0.2.2 release and dated December 19, 2026.

Open **Subscriptions** from the sidebar's W&B popover and select the projects to follow. Run changes within each project are combined into one in-app toast per refresh. In **Details**, search for a project by name, then filter its runs by group name. Use **Show all ranks** to inspect individual distributed reporters.

Run `npm ci` and `npm run typecheck` to validate changes. For a local directory installation, run `paseo plugin reload <plugin-id>` after edits.

Licensed under the GNU General Public License v3.0 or later; see [LICENSE](LICENSE).
