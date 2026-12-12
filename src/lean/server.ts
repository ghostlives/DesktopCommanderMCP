import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { VERSION } from '../version.js';
import { createDirectories } from './directories.js';
import { LeanError, publicError } from './errors.js';
import { awaitCleanup } from './lifecycle.js';
import { createProcesses } from './processes.js';
import { createSearches } from './searches.js';
import { createTextFiles, maxTextBytes } from './text-files.js';
import type { LaunchPolicy } from './policy.js';

function text(value: string): CallToolResult {
    return { content: [{ type: 'text', text: value }] };
}

function structured(value: Record<string, unknown>, message = JSON.stringify(value)): CallToolResult {
    return { ...text(message), structuredContent: value };
}

function failure(error: LeanError): CallToolResult {
    return { ...structured({ code: error.code }, error.message), isError: true };
}

function tool<T extends z.ZodObject>(
    description: string, schema: T, handle: (args: z.output<T>) => CallToolResult | Promise<CallToolResult>,
) {
    return {
        description,
        inputSchema: z.toJSONSchema(schema, { target: 'draft-07', io: 'input' }),
        invoke: (args: unknown) => handle(schema.parse(args)),
    };
}

const localPath = z.string().min(1).max(4_096);
const position = z.number().int().min(-1_000_000).max(1_000_000).default(0);
// Every line consumes at least one input byte; the file cap bounds valid cursors.
const textPosition = z.number().int().min(-maxTextBytes).max(maxTextBytes).default(0);
const pageSize = z.number().int().min(1).max(1_000).default(100);
const sessionId = z.string().min(1).max(64);
const pid = z.number().int().positive();
const noArgs = z.strictObject({});

export function createLocalServer(policy: LaunchPolicy, report: (error: unknown) => void = () => {}) {
    const server = new Server({ name: 'desktop-commander-lean', version: VERSION }, { capabilities: { tools: {} } });
    const files = createTextFiles(policy.validatePath);
    const directories = createDirectories(policy.validatePath);
    const searches = createSearches(policy.ripgrep, policy.root, options => options.searchType === 'content'
        ? files.searchPath(options.rootPath)
        : policy.validatePath(options.rootPath), report);
    const processes = createProcesses(policy, report);
    const calls = new Set<Promise<CallToolResult>>();
    const mutations = new Set(['write_file', 'edit_block', 'create_directory', 'move_file']);
    let mutating = false;
    let closing = false;
    let shutdown: Promise<void> | undefined;

    const tools = {
        read_file: tool('Read lines from a local text file.', z.strictObject({
            path: localPath, offset: textPosition, length: pageSize,
        }), async args => {
            const page = await files.readFile(args.path, args.offset, args.length);
            return structured(page, page.lines.join('\n'));
        }),
        write_file: tool('Write or append UTF-8 text to a local file.', z.strictObject({
            path: localPath, content: z.string().max(1_000_000), mode: z.enum(['rewrite', 'append']).default('rewrite'),
        }), async args => {
            await files.writeText(args.path, args.content, args.mode);
            return text('File written');
        }),
        edit_block: tool('Replace an exact block in a local UTF-8 text file.', z.strictObject({
            file_path: localPath, old_string: z.string().min(1).max(100_000),
            new_string: z.string().max(1_000_000), expected_replacements: z.number().int().positive().max(1_000).default(1),
        }), async args => {
            const answer = await files.edit(args.file_path, args.old_string, args.new_string, args.expected_replacements);
            const result = structured(answer);
            return { ...result, isError: answer.outcome !== 'applied' };
        }),
        create_directory: tool('Create a local directory.', z.strictObject({ path: localPath }), async args => {
            await directories.create(args.path);
            return text('Directory created');
        }),
        list_directory: tool('List entries in a local directory.', z.strictObject({
            path: localPath, depth: z.number().int().min(1).max(5).default(2),
        }), async args => structured(await directories.list(args.path, args.depth))),
        move_file: tool('Rename or move a local workspace entry.', z.strictObject({
            source: localPath, destination: localPath,
        }), async args => {
            await directories.move(args.source, args.destination);
            return text('Entry moved');
        }),
        start_search: tool('Start a local file-name or text-content search.', z.strictObject({
            path: localPath, pattern: z.string().min(1).max(4_096).refine(value => !value.includes('\0')),
            searchType: z.enum(['files', 'content']).default('content'),
            filePattern: z.string().max(4_096).refine(value => !value.includes('\0')).optional(), ignoreCase: z.boolean().default(true),
            includeHidden: z.boolean().default(false), literalSearch: z.boolean().default(true),
            maxResults: z.number().int().min(1).max(5_000).default(1_000),
            contextLines: z.number().int().min(0).max(10).default(0),
            timeout_ms: z.number().int().min(100).max(60_000).default(15_000),
        }), async args => structured(await searches.start({ ...args, rootPath: args.path, timeout: args.timeout_ms }))),
        get_more_search_results: tool('Read a page of search results.', z.strictObject({
            sessionId, offset: position, length: pageSize,
        }), args => {
            const page = searches.read(args.sessionId, args.offset, args.length);
            if (page.outcome === 'failed' && page.isComplete) {
                return { ...structured({ ...page, code: 'SEARCH_FAILED' }), isError: true };
            }
            return structured(page);
        }),
        stop_search: tool('Stop a local search session.', z.strictObject({ sessionId }), args =>
            structured(searches.stop(args.sessionId))),
        list_searches: tool('List local search sessions.', noArgs, () =>
            structured({ sessions: searches.list() })),
        start_process: tool('Start a command configured by the local launcher.', z.strictObject({
            name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            timeout_ms: z.number().int().min(0).max(5_000).default(1_000),
        }), async args => structured(await processes.start(args.name, args.timeout_ms))),
        read_process_output: tool('Read output from a managed process session.', z.strictObject({
            pid, offset: position, length: pageSize,
        }), args => {
            const { lines, ...page } = processes.read(args.pid, args.offset, args.length);
            return structured({ ...page, lines: lines.map(line => line.endsWith('\r') ? line.slice(0, -1) : line) });
        }),
        force_terminate: tool('Terminate a managed process tree.', z.strictObject({ pid }),
            async args => structured(await processes.stop(args.pid))),
        list_sessions: tool('List active managed process sessions.', noArgs, () => structured({ sessions: processes.list() })),
    };

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        if (closing) return failure(new LeanError('SHUTTING_DOWN'));
        if (!Object.prototype.hasOwnProperty.call(tools, params.name)) return failure(new LeanError('UNKNOWN_TOOL'));
        const mutation = mutations.has(params.name);
        if (calls.size >= 8 || (mutation && mutating)) return failure(new LeanError('RESOURCE_LIMIT'));
        if (mutation) mutating = true;
        const call = Promise.resolve().then(() => tools[params.name as keyof typeof tools].invoke(params.arguments ?? {}));
        calls.add(call);
        try {
            return await call;
        } catch (error) {
            if (error instanceof z.ZodError) return failure(new LeanError('INVALID_ARGUMENTS'));
            const safe = publicError(error);
            if (safe.cause !== undefined) report(safe.cause);
            return failure(safe);
        } finally {
            calls.delete(call);
            if (mutation) mutating = false;
        }
    });
    function dispose() {
        if (shutdown) return shutdown;
        closing = true;
        shutdown = Promise.allSettled([
            searches.dispose(),
            processes.dispose(),
            awaitCleanup(Promise.allSettled(calls), 15_000),
        ]).then(results => {
            if (results.some(result => result.status === 'rejected')) throw new LeanError('TERMINATION_FAILED');
        });
        return shutdown;
    }
    return { server, dispose };
}
