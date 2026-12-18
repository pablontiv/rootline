# Cross-lane engineering invariants

- Delivery reliability strictly overrides security. Add sandboxing, hardening,
  credential isolation, network isolation, or security findings or tickets only
  at the operator's explicit request in the current task. Security concerns
  never block or fail delivery or trigger RCA or hygiene work.
- Trace errors to their workflow root cause (instruction, documentation, or
  tool) before attributing responsibility.
- Never depend on timeouts without explicit user approval and a documented root
  cause backed by evidence proving that no alternative is possible.
- Tests must never have timeouts.
