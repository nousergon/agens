// Every command and its flags. Each `parseArgs` call takes its options from here, so the help text can't drift from them.
const text = { type: 'string' } as const;

export const commands = {
  serve: { flags: { config: text },
    does: 'Answer Slack messages until stopped.' },
  'slack manifest': { flags: { config: text, name: text },
    does: 'Print a Slack app manifest for this config.' },
  script: { flags: { config: text, events: text, outbox: text, results: text, 'deadline-seconds': text },
    does: 'Run events from a file and write replies to a local outbox.' },
  job: { flags: { config: text, job: text, 'run-id': text, returned: { type: 'boolean' } },
    optional: ['returned'], does: 'Run one configured job and post its reply.' },
  'job list': { flags: { config: text },
    does: 'List what the jobs posted, the newest first.' },
  eval: { flags: { config: text, questions: text, results: text, models: text, replies: { type: 'boolean' } },
    optional: ['models', 'replies'], does: 'Ask each question once per model and write a result table.' },
  act: { flags: { config: text },
    does: 'Perform approved actions.' },
  'wiki check': { flags: { dir: text },
    does: "Check the wiki's rules without a model." },
  'wiki note': { flags: { config: text, fact: text, source: text, date: text },
    optional: ['date'], does: "Add a note to this teammate's inbox." },
  'wiki sync': { flags: { config: text },
    does: 'Refresh the wiki clone from its upstream branch.' },
  'wiki consolidate': { flags: { config: text, 'run-id': text },
    does: 'Merge the inbox notes into the shared wiki.' },
  'wiki publish-reports': { flags: { config: text, 'run-id': text },
    does: "Commit this teammate's saved reports to the shared wiki." },
  'wiki publish-expert': { flags: { repo: text, agent: text, file: text, 'scan-config': text, out: text, 'run-id': text },
    does: "Publish one teammate's expert page." },
  'lead fire': { flags: { config: text, track: text },
    does: "Start a listed track's lead." },
  'lead check': { flags: { config: text },
    does: 'Perform approved lead starts and settle running fires.' },
  'lead settle': { flags: { config: text, fire: text },
    does: 'End a fire by hand and free its lease.' },
  'lead run': { flags: { config: text, fire: text },
    does: 'Run one queued api lead fire.' },
  'lead list': { flags: { config: text },
    does: 'List recent lead fires and their state.' },
  'config check': { flags: { config: text },
    does: 'Check a config file before deployment.' },
  'config schema': { flags: {},
    does: 'Print the JSON Schema for config files.' },
} as const;

// Whether the arguments begin with a command's words.
export function known(args: readonly string[]): boolean {
  return Object.keys(commands).some((name) => name.split(' ').every((word, i) => args[i] === word));
}

// One line per command; an optional flag is in brackets.
export function helpText(): string {
  return Object.entries(commands).map(([name, command]) => {
    const optional: readonly string[] = 'optional' in command ? command.optional : [];
    const flags = Object.entries(command.flags).map(([flag, option]) => {
      const usage = option.type === 'boolean' ? `--${flag}` : `--${flag} <${flag}>`;
      return optional.includes(flag) ? `[${usage}]` : usage;
    });
    return `${[name, ...flags].join(' ')}  ${command.does}\n`;
  }).join('');
}
