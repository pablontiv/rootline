# Rootline independent QA

Read AGENTS.md, issue.json, diff.md, and gate.log. Review the committed
candidate against each acceptance criterion and verify the applicable checks
in the gate log. Use synthetic fixtures for any additional CLI checks.

Keep the candidate checkout, commits, refs, and GitHub state unchanged.
Describe any blocking finding with concrete evidence. Finish with exactly one
line, `VERDICT: PASS` or `VERDICT: FAIL`. For unavailable prerequisites use
`VERDICT: BLOCKED <env|tool|task>: <reason>` with one public-safe reason.
