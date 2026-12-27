# omp-tools

A toolset for [Oh My Pi](https://github.com/can1357/oh-my-pi) on Linux.
It adds persistent Python, line-based editing and peer tasks to stock OMP.
Tested with OMP 19.7.0.

## Start

Install OMP, Rust via rustup, a C compiler, Git and Python 3.10+.
From the checkout root:

```sh
cargo build --release --locked
bin/omp --cwd /path/to/project
```

Use `/usr/local/bin/omp` directly for an unmodified session. If OMP is
installed elsewhere, set `OMP_BIN` to the absolute path of the original
executable.

The launcher selects `read`, `edit`, `eval`, `web`, `ask`, `todo`, `task`,
`wait` and `ipc`. It omits `ask` for `-p`, `--print`, `--mode` and non-terminal
stdin. `--tools` replaces the selection. `--no-tools` skips the extension.
The launcher disables rules, skills, LSP, MCP and extension autodiscovery.
Set `OMP_PVE_ROOT` to a project's absolute path to also load its
`.omp/extensions/pve.ts` there and in subdirectories, including via `--cwd`.

[Extension guide](docs/tools.md) covers the Python worker, delegation,
addressing, storage and recovery. In a chat, read `:/` for
an index or `:/help/edit` for a specific tool. After Rust changes, rebuild
with the command above. Restart OMP to load a new binary or extension.

## Local configuration

The launcher loads `extension/config.yml` and then, if present,
`$XDG_CONFIG_HOME/omp-tools/config.yml` (default `~/.config/omp-tools/config.yml`).
Use the latter for personal OMP settings, including task models. No model
configuration is required to delegate with the current model.

```yaml
modelRoles:
  smol: provider/model-id
  task: '@task-fast'
  task-fast: provider/model-id
  task-review: another-provider/another-model
```

Replace the example IDs with models available to OMP. `smol` selects the
researcher for `web` with `focus`. It reads [its system prompt](prompts/web.md)
on each run. The `web` role selects search backends.
A fresh task can request `fast` or `review` by name. Forks keep their
parent's model.

## Development

Run `./check` for the worker, Rust and OMP integration checks. The integration
check starts the installed OMP with a temporary home and local model and
search fixtures. It needs no credentials. To check the staged tree before
each commit, use `git config core.hooksPath .githooks`.

For incompatible storage protocol changes, bump `--store-v2` in both the
extension and the binary so mismatched versions stop before running a command.
