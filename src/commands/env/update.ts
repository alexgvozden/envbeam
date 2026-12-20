import { makeLogger, makePrompter, runCommand } from '../shared.js';
import { runProvision, type ProvisionCliOptions } from './provisionRunner.js';

/** `envbeam env update NAME` — redeploy an existing environment with current state. */
export async function envUpdateCommand(name: string, opts: ProvisionCliOptions): Promise<number> {
  const logger = makeLogger(opts);
  const prompter = makePrompter(opts);
  return runCommand(logger, () =>
    runProvision(logger, prompter, { ...opts, env: name }, 'update-only'),
  );
}
