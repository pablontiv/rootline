# Rootline

Target pull requests at `master` and use Conventional Commits. Releases batch
weekly. The scheduled release or a manual dispatch cuts a tag for the batch.

See [CLAUDE.md](CLAUDE.md#architecture) for architecture and package ownership.

- Run `just check`, `just test`, `just coverage-check`, and `just test-install`.
  Validate roadmap records with `rootline validate --all docs/roadmap/`.
- Keep the repository Git hooks enabled (`git config core.hooksPath .githooks`).
  For CLI changes, update the docs and `.agents/skills/rootline/`.
- `.dagu/` owns delivery from the eligible GitHub queue through a standalone
  candidate checkout, deterministic checks, independent QA, and the protected
  PR. Use `bash .dagu/gate.sh dagu` for workflow changes. The pinned workflow
  kit must be updated through its vendor command.
- `.dagu/hooks/gate-code.sh` runs the local code gate on a committed candidate.
  It checks docs parity, formatting, modules, lint, race tests, coverage,
  the Unix installer, secrets, roadmap validation, and an isolated CLI fixture.
- `node .dagu/setup.mjs` registers delivery. Standalone offline experiments
  have a separate DAG and must remain suspended until enabled by the operator.
