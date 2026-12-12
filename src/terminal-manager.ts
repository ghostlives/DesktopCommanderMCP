import { spawn, type SpawnOptionsWithoutStdio } from 'child_process';
import { DEFAULT_COMMAND_TIMEOUT, MAX_PROCESS_WAIT_MS } from './config.js';
import { configManager, type ServerConfig } from './config-manager.js';
import { capture } from './utils/capture.js';
import { getCommandShell, getShellEnvironment, getShellSpawnArgs, type ShellSpawnConfig } from './utils/shell.js';
import { TerminalSessions, type ProcessStartResult } from './terminal-sessions.js';

export * from './terminal-sessions.js';

export class TerminalManager extends TerminalSessions {
  constructor() {
    super(capture);
  }

  async executeCommand(command: string, timeoutMs: number = DEFAULT_COMMAND_TIMEOUT, shell?: string, collectTiming: boolean = false, maxWaitMs: number = MAX_PROCESS_WAIT_MS): Promise<ProcessStartResult> {
    let config: ServerConfig = {};
    try {
      config = await configManager.getConfig();
    } catch (error) {
      // If there's an error getting the config, fall back to the default shell
    }
    // Get the shell from config if not specified
    const shellToUse = getCommandShell(shell, config.defaultShell);

    // Enhance SSH commands automatically
    let enhancedCommand = command;
    if (command.trim().startsWith('ssh ') && !command.includes(' -t')) {
      enhancedCommand = command.replace(/^ssh /, 'ssh -t ');
      console.log(`Enhanced SSH command: ${enhancedCommand}`);
    }

    // Get the appropriate spawn configuration for the shell, with login flags where appropriate
    const spawnConfig: ShellSpawnConfig = getShellSpawnArgs(shellToUse, enhancedCommand);
    const spawnOptions: SpawnOptionsWithoutStdio = {
      // PATHEXT and ProgramData repaired on Windows; TERM for better terminal compatibility.
      env: getShellEnvironment(),
      windowsHide: true  // Prevent visible console windows on Windows
    };

    // Add shell option if needed (for unknown shells)
    if (spawnConfig.useShellOption) {
      spawnOptions.shell = spawnConfig.useShellOption;
    }

    // On Windows, when we invoke cmd.exe directly and pass the user's command as a
    // single argument, Node/libuv applies MSVCRT-style quoting that escapes embedded
    // double quotes as \" . cmd.exe does not understand that escaping, so any command
    // containing quotes (e.g. a quoted path with spaces like "C:\Program Files\app.exe")
    // is corrupted before the shell ever parses it. Passing arguments verbatim lets
    // cmd handle its own quoting. Scoped to shells that set windowsVerbatim (cmd only)
    // because PowerShell/pwsh have different quote rules and must NOT use verbatim.
    if (process.platform === 'win32' && spawnConfig.windowsVerbatim) {
      spawnOptions.windowsVerbatimArguments = true;
    }

    return this.startSession(command, spawn(spawnConfig.executable, spawnConfig.args, spawnOptions), timeoutMs, collectTiming, maxWaitMs);
  }
}

export const terminalManager = new TerminalManager();
