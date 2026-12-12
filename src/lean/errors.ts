const messages = {
    UNKNOWN_TOOL: 'Unknown local tool',
    INVALID_ARGUMENTS: 'Invalid tool arguments',
    PATH_DENIED: 'Path is unavailable under the workspace policy',
    NOT_FOUND: 'Workspace entry not found',
    ACCESS_DENIED: 'Access denied',
    UNSUPPORTED_FILE: 'Expected a supported regular text file',
    RESOURCE_LIMIT: 'Local resource limit reached',
    SHUTTING_DOWN: 'Local server is shutting down',
    SEARCH_NOT_FOUND: 'Unknown search session',
    SEARCH_START_FAILED: 'Search could not start',
    SEARCH_FAILED: 'Search did not complete successfully',
    COMMAND_NOT_FOUND: 'Unknown launcher-configured command',
    PROCESS_NOT_FOUND: 'Unknown managed process session',
    PROCESS_START_FAILED: 'Managed process could not start',
    TERMINATION_FAILED: 'Could not confirm child cleanup',
    OPERATION_FAILED: 'Local operation failed',
} as const;

export type ErrorCode = keyof typeof messages;

export class LeanError extends Error {
    constructor(readonly code: ErrorCode, cause?: unknown) {
        super(messages[code]);
        this.cause = cause;
    }
    cause?: unknown;
}

export function publicError(error: unknown): LeanError {
    if (error instanceof LeanError) return error;
    switch ((error as NodeJS.ErrnoException | undefined)?.code) {
        case 'ENOENT':
        case 'ENOTDIR': return new LeanError('NOT_FOUND', error);
        case 'EACCES':
        case 'EPERM': return new LeanError('ACCESS_DENIED', error);
        default: return new LeanError('OPERATION_FAILED', error);
    }
}
