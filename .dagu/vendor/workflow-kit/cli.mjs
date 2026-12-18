#!/usr/bin/env node
import { main, requireThat } from './lib/runtime.mjs';
import { select } from './lib/select.mjs';
import { notify } from './lib/notify.mjs';
import { prune } from './lib/prune.mjs';
import { freeze } from './lib/freeze.mjs';
import { agentTelemetry } from './lib/agent-telemetry.mjs';
import { harnessReport } from './lib/harness-report.mjs';
import { experimentReport } from './lib/experiment-report.mjs';
import { daguGate } from './lib/dagu-gate.mjs';
import { vendor } from './lib/vendor.mjs';

import { delivery } from './lib/delivery.mjs';
import { attempt } from './lib/attempt.mjs';
import { prCi } from './lib/pr-ci.mjs';
import { experiment } from './lib/experiment.mjs';
import { rca } from './lib/rca.mjs';
import { issueHygiene } from './lib/issue-hygiene.mjs';
import { route } from './lib/routing.mjs';

const commands = new Map(Object.entries({ select, notify, route, prune, freeze, delivery, attempt, experiment, rca, vendor,
  'issue-hygiene': issueHygiene, 'pr-ci': prCi,
  'agent-telemetry': agentTelemetry, 'harness-report': harnessReport, 'experiment-report': experimentReport, 'dagu-gate': daguGate }));
main(() => {
  const [command, ...args] = process.argv.slice(2);
  const usage = `Usage: workflow-kit ${[...commands.keys()].join('|')} [ARGS]`;
  if (command === '--help' && !args.length) {
    console.log(usage);
    return;
  }
  const handler = commands.get(command);
  requireThat(handler, usage);
  return handler(args);
});
