import os from 'node:os';
import { execSync } from 'node:child_process';
import type { CommandRunner } from './exec.js';
import type { Prompter } from './prompt.js';
import type { Logger } from './logger.js';

/**
 * On Windows, refresh process.env.PATH from the registry.
 * This allows us to see newly installed tools without restarting the terminal.
 */
function refreshPathOnWindows(): void {
  if (os.platform() !== 'win32') return;

  try {
    // Read User PATH from registry
    const userPath = execSync(
      'reg query "HKCU\\Environment" /v Path',
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    )
      .split('\n')
      .find((line) => line.includes('REG_'))
      ?.replace(/.*REG_[A-Z_]+\s+/, '')
      .trim() ?? '';

    // Read System PATH from registry
    const systemPath = execSync(
      'reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path',
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
    )
      .split('\n')
      .find((line) => line.includes('REG_'))
      ?.replace(/.*REG_[A-Z_]+\s+/, '')
      .trim() ?? '';

    // Combine and update process.env.PATH
    const newPath = [systemPath, userPath].filter(Boolean).join(';');
    if (newPath) {
      process.env.PATH = newPath;
    }
  } catch {
    // Ignore errors - fall back to existing PATH
  }
}

export interface ToolDef {
  command: string;
  name: string;
  installCommands: {
    win32: string;
    darwin: string;
    linux: string;
  };
  checkArgs?: string[];
  url?: string;
}

export const TOOLS: Record<string, ToolDef> = {
  doppler: {
    command: 'doppler',
    name: 'Doppler CLI',
    installCommands: {
      win32: 'winget install DopplerHQ.doppler',
      darwin: 'brew install dopplerhq/cli/doppler',
      linux: 'curl -sLf https://cli.doppler.com/install.sh | sh',
    },
    checkArgs: ['--version'],
    url: 'https://docs.doppler.com/docs/install-cli',
  },
  age: {
    command: 'age',
    name: 'age encryption',
    installCommands: {
      win32: 'winget install FiloSottile.age',
      darwin: 'brew install age',
      linux: 'apt install age  # or: dnf install age',
    },
    checkArgs: ['--version'],
    url: 'https://github.com/FiloSottile/age#installation',
  },
  'age-keygen': {
    command: 'age-keygen',
    name: 'age-keygen',
    installCommands: {
      win32: 'winget install FiloSottile.age',
      darwin: 'brew install age',
      linux: 'apt install age  # or: dnf install age',
    },
    checkArgs: ['--version'],
    url: 'https://github.com/FiloSottile/age#installation',
  },
  aws: {
    command: 'aws',
    name: 'AWS CLI',
    installCommands: {
      win32: 'winget install Amazon.AWSCLI',
      darwin: 'brew install awscli',
      linux: 'curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip" && unzip awscliv2.zip && sudo ./aws/install',
    },
    checkArgs: ['--version'],
    url: 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html',
  },
  git: {
    command: 'git',
    name: 'Git',
    installCommands: {
      win32: 'winget install Git.Git',
      darwin: 'brew install git',
      linux: 'apt install git  # or: dnf install git',
    },
    checkArgs: ['--version'],
    url: 'https://git-scm.com/downloads',
  },
  docker: {
    command: 'docker',
    name: 'Docker',
    installCommands: {
      win32: 'winget install Docker.DockerDesktop',
      darwin: 'brew install --cask docker',
      linux: 'curl -fsSL https://get.docker.com | sh',
    },
    checkArgs: ['--version'],
    url: 'https://docs.docker.com/get-docker/',
  },
  tar: {
    command: 'tar',
    name: 'tar',
    installCommands: {
      win32: 'Built into Windows 10+',
      darwin: 'Built into macOS',
      linux: 'apt install tar  # usually pre-installed',
    },
    checkArgs: ['--version'],
  },
  // PostgreSQL client tools — pg_dump/psql ship together (libpq). Both entries
  // use the same install command so ensureTools can request either.
  pg_dump: {
    command: 'pg_dump',
    name: 'PostgreSQL client (pg_dump/psql)',
    installCommands: {
      win32: 'winget install PostgreSQL.PostgreSQL',
      darwin: 'brew install libpq && brew link --force libpq',
      linux: 'sudo apt-get install -y postgresql-client || sudo dnf install -y postgresql',
    },
    checkArgs: ['--version'],
    url: 'https://www.postgresql.org/download/',
  },
  psql: {
    command: 'psql',
    name: 'PostgreSQL client (psql)',
    installCommands: {
      win32: 'winget install PostgreSQL.PostgreSQL',
      darwin: 'brew install libpq && brew link --force libpq',
      linux: 'sudo apt-get install -y postgresql-client || sudo dnf install -y postgresql',
    },
    checkArgs: ['--version'],
    url: 'https://www.postgresql.org/download/',
  },
  // MySQL/MariaDB client tools — mysqldump/mysql ship together.
  mysqldump: {
    command: 'mysqldump',
    name: 'MySQL client (mysqldump/mysql)',
    installCommands: {
      win32: 'winget install Oracle.MySQL',
      darwin: 'brew install mysql-client && brew link --force mysql-client',
      linux: 'sudo apt-get install -y default-mysql-client || sudo dnf install -y mysql',
    },
    checkArgs: ['--version'],
    url: 'https://dev.mysql.com/downloads/',
  },
  mysql: {
    command: 'mysql',
    name: 'MySQL client (mysql)',
    installCommands: {
      win32: 'winget install Oracle.MySQL',
      darwin: 'brew install mysql-client && brew link --force mysql-client',
      linux: 'sudo apt-get install -y default-mysql-client || sudo dnf install -y mysql',
    },
    checkArgs: ['--version'],
    url: 'https://dev.mysql.com/downloads/',
  },
  // Neo4j client — cypher-shell talks to the server over bolt (the psql analog).
  // Homebrew ships it standalone; on Linux it lives in Neo4j's own apt/yum repo,
  // so the package may be absent on a stock distro — fall back to installing the
  // full `neo4j` package (which bundles cypher-shell) if the client isn't found.
  'cypher-shell': {
    command: 'cypher-shell',
    name: 'Neo4j client (cypher-shell)',
    installCommands: {
      win32: 'winget install Neo4j.Neo4j',
      darwin: 'brew install cypher-shell',
      linux: 'sudo apt-get install -y cypher-shell || sudo dnf install -y cypher-shell || sudo apt-get install -y neo4j',
    },
    checkArgs: ['--version'],
    url: 'https://neo4j.com/docs/operations-manual/current/cypher-shell/',
  },
  // ---- language package managers (project dependency sync on pull) ----
  uv: {
    command: 'uv',
    name: 'uv (Python)',
    installCommands: {
      win32: 'winget install --id=astral-sh.uv -e',
      darwin: 'brew install uv',
      linux: 'curl -LsSf https://astral.sh/uv/install.sh | sh',
    },
    checkArgs: ['--version'],
    url: 'https://docs.astral.sh/uv/getting-started/installation/',
  },
  poetry: {
    command: 'poetry',
    name: 'Poetry (Python)',
    installCommands: {
      win32: 'pip install --user poetry',
      darwin: 'brew install poetry',
      linux: 'curl -sSL https://install.python-poetry.org | python3 -',
    },
    checkArgs: ['--version'],
    url: 'https://python-poetry.org/docs/#installation',
  },
  pipenv: {
    command: 'pipenv',
    name: 'Pipenv (Python)',
    installCommands: {
      win32: 'pip install --user pipenv',
      darwin: 'brew install pipenv',
      linux: 'pip install --user pipenv',
    },
    checkArgs: ['--version'],
  },
  // Node package managers install via npm, which is guaranteed present (envbeam runs on Node).
  pnpm: {
    command: 'pnpm',
    name: 'pnpm',
    installCommands: {
      win32: 'npm install -g pnpm',
      darwin: 'npm install -g pnpm',
      linux: 'npm install -g pnpm',
    },
    checkArgs: ['--version'],
  },
  yarn: {
    command: 'yarn',
    name: 'Yarn',
    installCommands: {
      win32: 'npm install -g yarn',
      darwin: 'npm install -g yarn',
      linux: 'npm install -g yarn',
    },
    checkArgs: ['--version'],
  },
  bun: {
    command: 'bun',
    name: 'Bun',
    installCommands: {
      win32: 'npm install -g bun',
      darwin: 'npm install -g bun',
      linux: 'npm install -g bun',
    },
    checkArgs: ['--version'],
  },
  bundle: {
    command: 'bundle',
    name: 'Bundler (Ruby)',
    installCommands: {
      win32: 'gem install bundler',
      darwin: 'gem install bundler',
      linux: 'gem install bundler',
    },
    checkArgs: ['--version'],
  },
  composer: {
    command: 'composer',
    name: 'Composer (PHP)',
    installCommands: {
      win32: 'winget install Composer.Composer',
      darwin: 'brew install composer',
      linux: 'sudo apt-get install -y composer || sudo dnf install -y composer',
    },
    checkArgs: ['--version'],
    url: 'https://getcomposer.org/download/',
  },
  go: {
    command: 'go',
    name: 'Go toolchain',
    installCommands: {
      win32: 'winget install GoLang.Go',
      darwin: 'brew install go',
      linux: 'sudo apt-get install -y golang || sudo dnf install -y golang',
    },
    checkArgs: ['version'],
    url: 'https://go.dev/dl/',
  },
  cargo: {
    command: 'cargo',
    name: 'Cargo (Rust)',
    installCommands: {
      win32: 'winget install Rustlang.Rustup',
      darwin: 'brew install rust',
      linux: "curl https://sh.rustup.rs -sSf | sh -s -- -y",
    },
    checkArgs: ['--version'],
    url: 'https://rustup.rs/',
  },
  wrangler: {
    command: 'wrangler',
    name: 'Wrangler (Cloudflare CLI)',
    installCommands: {
      win32: 'npm install -g wrangler',
      darwin: 'npm install -g wrangler',
      linux: 'npm install -g wrangler',
    },
    checkArgs: ['--version'],
    url: 'https://developers.cloudflare.com/workers/wrangler/',
  },
};

function getPlatform(): 'win32' | 'darwin' | 'linux' {
  const p = os.platform();
  if (p === 'win32') return 'win32';
  if (p === 'darwin') return 'darwin';
  return 'linux';
}

export interface EnsureToolResult {
  installed: boolean;
  wasInstalled: boolean;
}

/**
 * Check if a tool is installed. If not, prompt user to install it.
 */
export async function ensureTool(
  toolName: string,
  runner: CommandRunner,
  logger: Logger,
  prompter: Prompter,
): Promise<EnsureToolResult> {
  const tool = TOOLS[toolName];
  const platform = getPlatform();

  // On Windows, refresh PATH from registry first - a tool may have been
  // installed in another terminal session but our PATH is stale
  if (platform === 'win32') {
    refreshPathOnWindows();
  }

  if (!tool) {
    // Unknown tool, just check if it exists
    const found = await runner.which(toolName);
    return { installed: !!found, wasInstalled: false };
  }

  // Check if already installed
  const found = await runner.which(tool.command);
  if (found) {
    return { installed: true, wasInstalled: false };
  }

  // Not installed - prompt user
  const installCmd = tool.installCommands[platform];

  logger.warn(`${tool.name} is not installed.`);
  logger.raw('');
  logger.raw(`  Install with: ${installCmd}`);
  if (tool.url) {
    logger.raw(`  More info: ${tool.url}`);
  }
  logger.raw('');

  // Installs run vendor scripts (some `curl | sh`), so require real consent.
  // On a TTY we prompt (default yes). Non-interactively we install ONLY when
  // the caller passed --yes (AutoPrompter with defaults=true) — never silently
  // in CI/piped runs, which would be RCE-by-default on a compromised endpoint.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const shouldInstall = await prompter.confirm(`Install ${tool.name} now?`, interactive);

  if (!shouldInstall) {
    if (!interactive) {
      logger.hint(`Skipped auto-install of ${tool.name} (non-interactive). Install it, or re-run with --yes.`);
    }
    return { installed: false, wasInstalled: false };
  }

  // Try to install
  logger.info(`Installing ${tool.name}...`);

  let installResult;
  if (platform === 'win32') {
    // Use cmd for Windows
    installResult = await runner.run('cmd', ['/c', installCmd], { allowFailure: true });
  } else {
    // Use sh for Unix
    installResult = await runner.run('sh', ['-c', installCmd], { allowFailure: true });
  }

  // On Windows, refresh PATH from registry to pick up newly installed tools
  // Do this regardless of exit code - winget returns non-zero if already installed
  if (platform === 'win32') {
    refreshPathOnWindows();
  }

  // Check if the tool is now available (regardless of installer exit code)
  const nowFound = await runner.which(tool.command);
  if (nowFound) {
    logger.success(`${tool.name} installed successfully.`);
    return { installed: true, wasInstalled: true };
  }

  // Tool still not found - report the actual install error if there was one
  if (installResult.code !== 0) {
    // Check if it's a "already installed" message (winget returns non-zero for this)
    const output = (installResult.stdout + installResult.stderr).toLowerCase();
    if (output.includes('already installed') || output.includes('no available upgrade')) {
      logger.warn(`${tool.name} is installed but not found in PATH.`);
      logger.hint('Try opening a new terminal window, or add the install location to your PATH.');
    } else {
      logger.error(`Installation failed. Please install manually:`);
      logger.raw(`  ${installCmd}`);
    }
  } else {
    logger.warn(`${tool.name} installed but not found in PATH. You may need to restart your terminal.`);
  }

  return { installed: false, wasInstalled: installResult.code === 0 };
}

/**
 * Ensure multiple tools are installed.
 */
export async function ensureTools(
  toolNames: string[],
  runner: CommandRunner,
  logger: Logger,
  prompter: Prompter,
): Promise<{ allInstalled: boolean; missing: string[] }> {
  const missing: string[] = [];

  for (const name of toolNames) {
    const result = await ensureTool(name, runner, logger, prompter);
    if (!result.installed) {
      missing.push(name);
    }
  }

  return { allInstalled: missing.length === 0, missing };
}
