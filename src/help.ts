import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';

// The one place the commands and their flags are named. `parseArgs` takes each command's options from the entry
// below, so the text a person reads and the flags a command accepts cannot drift apart.
type Options = NonNullable<ParseArgsConfig['options']>;
type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;
type Entry = { options: Options; about: string };

const config: Options = { config: { type: 'string' } };
// Every command reads --config the same way.
const withConfig = (options: Options): Options => ({ ...config, ...options });

// Listed here in the order the text shows them.
const COMMANDS = {
  serve: { options: withConfig({}), about: 'Answer Slack messages until stopped.' },
  script: { options: withConfig({ events: { type: 'string' }, outbox: { type: 'string' },
    results: { type: 'string' }, 'deadline-seconds': { type: 'string' } }),
    about: 'Answer the events of a script file and write the outbox and results.' },
  job: { options: withConfig({ job: { type: 'string' }, 'run-id': { type: 'string' } }),
    about: 'Post one scheduled job once per run ID.' },
  eval: { options: withConfig({ questions: { type: 'string' }, results: { type: 'string' },
    models: { type: 'string' } }), about: 'Ask a question file of each model and write the result table.' },
  act: { options: withConfig({}), about: 'Perform the approved actions, at most once each.' },
  'wiki note': { options: withConfig({ fact: { type: 'string' }, source: { type: 'string' },
    date: { type: 'string' } }),
    about: 'Add a note to this teammate\'s inbox.' },
  'wiki consolidate': { options: withConfig({ 'run-id': { type: 'string' } }),
    about: 'Merge every inbox into the shared wiki pages and push one commit.' },
  'lead fire': { options: withConfig({ track: { type: 'string' } }), about: 'Fire the routine for one track.' },
  'lead check': { options: withConfig({}), about: 'End or flag the fires whose run has stopped.' },
  'lead settle': { options: withConfig({ fire: { type: 'string' } }), about: 'Settle a fire by a person\'s word.' },
} satisfies Record<string, Entry>;

export type Command = keyof typeof COMMANDS;

// Each command's flags as `parseArgs` reads them. A table loses their literal types, so a value is widened here
// rather than at every use.
export function parsed(args: string[], name: Command): Values {
  return parseArgs({ args, options: COMMANDS[name].options }).values as Values;
}

export const COMMAND_NAMES = Object.keys(COMMANDS) as Command[];

// One line per command, its flags and what it does. Fixed text: it names no host, price or deployment.
export function helpText(): string {
  return COMMAND_NAMES.map((name) => {
    const { options, about } = COMMANDS[name];
    const flags = Object.entries(options).map(([flag, spec]) => ` --${flag} <${spec.type}>`).join('');
    return `${name}${flags}  ${about}`;
  }).join('\n') + '\n';
}

// `--help`, `-h` or `help` first, or on their own: the caller then reads no config.
export function asked(argv: string[]): boolean {
  return argv[0] === 'help' || argv.includes('--help') || argv.includes('-h');
}
