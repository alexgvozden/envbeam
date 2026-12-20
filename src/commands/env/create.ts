import { makeLogger, makePrompter, runCommand } from '../shared.js';
import { runProvision, type ProvisionCliOptions } from './provisionRunner.js';

/** `envbeam env create [NAME]` — provision a NEW environment (fails if it exists). */
export async function envCreateCommand(name: string | undefined, opts: ProvisionCliOptions): Promise<number> {
  const logger = makeLogger(opts);
  const prompter = makePrompter(opts);
  return runCommand(logger, () =>
    runProvision(logger, prompter, { ...opts, env: name ?? opts.env }, 'create-only'),
  );
}
