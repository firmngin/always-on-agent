// Terminal output: restrained colour, aligned rows, one header, grouped help.
// Colour only on a TTY; NO_COLOR (non-empty) disables, FORCE_COLOR (non-empty,
// not "0") enables, TERM=dumb disables. No emoji, no ASCII art.

const enabledFor = (stream) => {
  const force = process.env.FORCE_COLOR
  if (force !== undefined && force !== '' && force !== '0') return true
  const no = process.env.NO_COLOR
  if (no !== undefined && no !== '') return false
  if (process.env.TERM === 'dumb') return false
  return Boolean(stream.isTTY)
}

export function createPalette(stream = process.stdout) {
  const enabled = enabledFor(stream)
  const wrap = (code) => (text) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : text)
  return {
    enabled,
    accent: wrap('36'),
    bold: wrap('1'),
    dim: wrap('2'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
  }
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
let spinning = false

const clearSpinner = () => {
  if (spinning) process.stdout.write('\r\x1b[K')
}

/** Show an animated `label` while `work` runs. Prints nothing when piped. */
export async function withSpinner(label, work) {
  if (spinning || !process.stdout.isTTY || process.env.TERM === 'dumb') return work()
  const p = createPalette()
  let frame = 0
  const draw = () => {
    process.stdout.write(`\r\x1b[K${p.accent(FRAMES[frame % FRAMES.length])} ${label}`)
    frame += 1
  }
  spinning = true
  draw()
  const timer = setInterval(draw, 100)
  try {
    return await work()
  } finally {
    clearInterval(timer)
    clearSpinner()
    spinning = false
  }
}

export function out(line = '') {
  clearSpinner()
  process.stdout.write(`${line}\n`)
}

export function err(line = '') {
  clearSpinner()
  process.stderr.write(`${line}\n`)
}

/** `error: …` and optional `hint: …` on stderr. */
export function fail(message, hint) {
  const p = createPalette(process.stderr)
  err(`${p.red('error:')} ${message}`)
  if (hint) err(`${p.yellow('hint:')} ${hint}`)
}

/** One-line header: name, version, optional secondary text. */
export function header(name, version, secondary) {
  const p = createPalette()
  const parts = [p.bold(name), p.accent(version)]
  if (secondary) parts.push(p.dim(secondary))
  out(parts.join(' '))
}

/** Aligned `mark label  value` rows. */
export function rows(list) {
  const p = createPalette()
  const width = Math.max(0, ...list.map((r) => r.label.length))
  for (const row of list) {
    const mark = row.mark === 'ok' ? p.green('✓') : row.mark === 'warn' ? p.yellow('!') : row.mark === 'fail' ? p.red('✗') : ' '
    out(`  ${mark} ${row.label.padEnd(width)}  ${row.value}`)
  }
}

export function mark(kind) {
  const p = createPalette()
  return kind === 'ok' ? p.green('✓') : kind === 'warn' ? p.yellow('!') : p.red('✗')
}

export function dim(text) {
  return createPalette().dim(text)
}

export function helpText() {
  const p = createPalette()
  const g = (title) => p.dim(title)
  const cmd = (name, desc, pad = 38) => `  ${name.padEnd(pad)}${desc}`
  return [
    p.bold('Usage:') + ' fngin [command] [options]',
    '',
    'Run with no command to show status when the agent is running, or start it in',
    'the foreground.',
    '',
    g('Get started'),
    cmd('login', 'Sign in to Firmngin and save your provider API key'),
    cmd('login --firmngin', 'Configure optional Firmngin integration tokens'),
    cmd('service install', 'Install the background service (launchd / systemd --user)'),
    cmd('open', 'Open the local console in your browser'),
    cmd('doctor', 'Check the installation, configuration and port'),
    '',
    g('Run'),
    cmd('start', 'Start the background service, or run in the foreground'),
    cmd('trigger', 'Run the agent in the foreground (for supervisors)'),
    cmd('stop', 'Stop the running agent'),
    cmd('restart', 'Restart the running agent'),
    cmd('logs [-f] [-n N]', 'Show the agent log; -f follows it'),
    '',
    g('Inspect'),
    cmd('status [--json]', 'Show paths, login state and whether the agent is running'),
    cmd('token [--approval]', 'Print the local API token for the console'),
    cmd('env', 'Print the path to .env'),
    cmd('workspace', 'Print the agent workspace directory'),
    cmd('version', 'Print the CLI and runtime version'),
    '',
    g('Maintain'),
    cmd('update', 'Update fngin and the runtime, keeping data and .env'),
    cmd('service [install|uninstall|status]', 'Manage the background service'),
    cmd('logout [--firmngin]', 'Clear saved credentials'),
    '',
    p.dim('Examples'),
    cmd('fngin login', 'First-time setup'),
    cmd('fngin service install && fngin open', 'Run in the background and open the console'),
    cmd('fngin logs -f', 'Watch the agent log'),
    '',
    p.dim('Run `fngin <command> --help` for command options.'),
  ].join('\n')
}

const COMMAND_HELP = {
  login: [
    'Usage: fngin login [options]',
    '',
    'Options:',
    '  --firmngin         Configure optional Firmngin integration tokens only',
    '  --provider <name>  Provider to save the API key for',
    '  --api-key-stdin    Read the provider API key from stdin',
  ],
  logout: ['Usage: fngin logout [--firmngin]', '', '  --firmngin  Clear Firmngin integration tokens only'],
  trigger: ['Usage: fngin trigger', '', 'Run the agent in the foreground. Refuses if an agent is already running.'],
  start: ['Usage: fngin start', '', 'Start the background service if installed, else run in the foreground.'],
  stop: ['Usage: fngin stop', '', 'Stop the background service or a manual foreground process.'],
  restart: ['Usage: fngin restart', '', 'Restart the background service, or stop a manual process and tell you to run `fngin start`.'],
  logs: ['Usage: fngin logs [-f] [-n N]', '', 'Options:', '  -f      Follow the log', '  -n N    Number of lines (default 50)'],
  status: ['Usage: fngin status [--json]'],
  doctor: ['Usage: fngin doctor'],
  open: ['Usage: fngin open'],
  version: ['Usage: fngin version'],
  token: ['Usage: fngin token [--approval]', '', '  --approval  Print LOCAL_APPROVAL_TOKEN instead'],
  env: ['Usage: fngin env'],
  workspace: ['Usage: fngin workspace'],
  update: [
    'Usage: fngin update [options]',
    '',
    'Options:',
    '  --from <dir>   Update from a local checkout',
    '  --ref <ref>    Git branch/tag/commit (default main)',
    '  --repo <url>   Git repository URL',
    '  --no-deps      Skip npm install',
    '  --no-restart   Do not restart the background service after updating',
  ],
  service: [
    'Usage: fngin service [install|uninstall|status] [--force]',
    '',
    'With no argument, print the launchd (macOS) or systemd --user (Linux) template.',
    '  install    Write the unit file and enable it',
    '  uninstall  Stop and remove the unit file',
    '  status     Show whether the unit is installed and running',
    '  --force    Overwrite an existing unit file that differs',
  ],
}

export function commandHelp(command) {
  return (COMMAND_HELP[command] ?? [helpText()]).join('\n')
}

/** Edit distance for "did you mean". */
export function closeMatch(input, candidates) {
  let best = null
  let bestDistance = Infinity
  for (const candidate of candidates) {
    const distance = editDistance(input, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  const limit = Math.max(2, Math.floor(input.length / 3) + 1)
  return bestDistance <= limit ? best : null
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const saved = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1))
      previous = saved
    }
  }
  return row[b.length]
}
