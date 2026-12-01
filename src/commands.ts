// The commands a report tells an agent to run, written so that they work as they stand:
// with the env file the monitor reads, and with the address `setup` needs. AGENTS.md writes
// them the same way.
export const CLI_COMMAND = 'node --env-file-if-exists=.env src/cli.ts';
export const SETUP_COMMAND = `${CLI_COMMAND} setup --email <the developer's own address>`;
