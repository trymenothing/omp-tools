# omp-tools

Two launchers for [Oh My Pi](https://github.com/can1357/oh-my-pi) on Linux.
Tested with OMP 19.7.0 at `/usr/local/bin/omp`. Use only in trusted
workspaces. Shell commands and Python have your user account's privileges.

| Launcher | Interactive tools | Noninteractive defaults |
| --- | --- | --- |
| `bin/omp` | Native `bash`, `ask`, `web_search`, `read`, `edit` | `bash`, `web_search` |
| `bin/tryomp` | `read`, `edit`, `eval`, `web`, `ask`, `todo`, `task`, `wait`, `ipc` | Same except `ask` |

## Start

`bin/omp` works without a build. For `bin/tryomp`, install Rust via rustup,
a C compiler, Git and Python 3.10+ and run from the checkout root:

```sh
cargo build --locked
bin/tryomp --cwd /path/to/project
```

Run either launcher by path or add the checkout's `bin` to `PATH`.
The launchers don't set a proxy or change your global OMP config. They
skip rules and skills. With the default tool lists they also skip extension
autodiscovery. `-p`, `--print`, `--mode` and non-terminal stdin select
noninteractive defaults. `--tools` or `--no-tools` bypasses tool selection.
Set `OMP_PVE_ROOT` to a project's absolute path to also load its
`.omp/extensions/pve.ts` there and in subdirectories, including via `--cwd`.

[Extension guide](docs/tools.md) covers the Python worker, delegation,
addressing, storage and recovery. In a `tryomp` chat, read `help://` for
an index or `help://edit` for a specific tool. Rebuild after Rust changes;
restart OMP after changes to the extension.

## Optional compact build

`python3 mini/compact.py` builds a private copy of OMP 19.7.0 at
`~/.local/lib/omp-mini/omp`. It checks embedded templates, shortens prompt
text and verifies tool schemas before replacing the copy. It never writes
to the system binary. Both launchers use the copy while it is at least as
new as `/usr/local/bin/omp`. After an update they fall back to stock OMP.
Do not reuse the patch offsets on a different build.

With the compact build, interactive `bin/omp` also loads `mini/lean.ts`
and `mini/echo.ts` to shorten repeated tool output. `bin/tryomp` has its
own context handling. `python3 mini/rounds.py --help` describes the
separate read-only session usage report.

## Development

Run `./check` for the worker and Rust checks. To run the same checks on
the staged tree before each commit, use `git config core.hooksPath .githooks`.
