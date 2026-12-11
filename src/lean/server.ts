import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { LocalSearchManager } from '../local-search-manager.js';
import { startSearchAnswer, searchResultsAnswer } from '../handlers/search-answers.js';
import { createDirectoryOperations } from '../tools/directory-operations.js';
import { replaceText } from '../tools/text-edit.js';
import { VERSION } from '../version.js';
import { createProcesses } from './processes.js';
import { processEnvironment } from './process-environment.js';
import { createTextFiles, excludedContentExtensions } from './text-files.js';
import type { LaunchPolicy } from './policy.js';

function text(value: string): CallToolResult {
    const limit = 1_000_000;
    const bounded = value.length <= limit ? value : value.slice(0, limit) + '\n[Output truncated]';
    return { content: [{ type: 'text', text: bounded }] };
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

const localPath = z.string().min(1);
const position = z.number().int().min(-1_000_000).max(1_000_000).default(0);
const pageSize = z.number().int().min(1).max(1_000).default(100);
const sessionId = z.string().min(1);
const pid = z.number().int().positive();
const noArgs = z.strictObject({});

export function createLocalServer(policy: LaunchPolicy) {
    const server = new Server({ name: 'desktop-commander-lean', version: VERSION }, { capabilities: { tools: {} } });
    const files = createTextFiles(policy.validatePath);
    const directories = createDirectoryOperations(policy.validatePath);
    const searches = new LocalSearchManager(
        policy.validatePath, async () => policy.ripgrep, undefined, excludedContentExtensions, processEnvironment(),
    );
    const processes = createProcesses(policy);

    const tools = {
        read_file: tool('Read lines from a local text file.', z.strictObject({
            path: localPath, offset: position, length: pageSize,
        }), async args => text(String((await files.readFile(args.path, args.offset, args.length)).content))),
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
            const answer = await replaceText({
                readText: files.readForEdit, writeText: files.writeText, getWriteLineLimit: async () => 50,
            }, args.file_path, { search: args.old_string, replace: args.new_string }, args.expected_replacements);
            return text(answer.content.map(item => item.text).join('\n'));
        }),
        create_directory: tool('Create a local directory.', z.strictObject({ path: localPath }), async args => {
            await directories.createDirectory(args.path);
            return text('Directory created');
        }),
        list_directory: tool('List entries in a local directory.', z.strictObject({
            path: localPath, depth: z.number().int().min(1).max(5).default(2),
        }), async args => text((await directories.listDirectory(args.path, args.depth)).join('\n'))),
        move_file: tool('Rename or move a local workspace entry.', z.strictObject({
            source: localPath, destination: localPath,
        }), async args => {
            await directories.moveFile(args.source, args.destination);
            return text('Entry moved');
        }),
        start_search: tool('Start a local file-name or text-content search.', z.strictObject({
            path: localPath, pattern: z.string().min(1).max(4_096),
            searchType: z.enum(['files', 'content']).default('content'),
            filePattern: z.string().max(4_096).optional(), ignoreCase: z.boolean().default(true),
            includeHidden: z.boolean().default(false), literalSearch: z.boolean().default(true),
            maxResults: z.number().int().min(1).max(5_000).default(1_000),
            contextLines: z.number().int().min(0).max(10).default(0),
            timeout_ms: z.number().int().min(100).max(60_000).default(15_000),
        }), async args => {
            const searchPath = args.searchType === 'content'
                ? await files.searchPath(args.path)
                : await policy.validatePath(args.path);
            const result = await searches.startSearch({ ...args, rootPath: searchPath, timeout: args.timeout_ms });
            const answer = startSearchAnswer(result, args);
            return {
                ...text(answer.content.map(item => item.text).join('\n')),
                isError: answer.isError,
                structuredContent: { sessionId: result.sessionId, outcome: result.outcome },
            };
        }),
        get_more_search_results: tool('Read a page of search results.', z.strictObject({
            sessionId, offset: position, length: pageSize,
        }), args => {
            const answer = searchResultsAnswer(searches.readSearchResults(args.sessionId, args.offset, args.length), args.offset);
            return { ...text(answer.content.map(item => item.text).join('\n')), isError: answer.isError };
        }),
        stop_search: tool('Stop a local search session.', z.strictObject({ sessionId }), args =>
            text(searches.terminateSearch(args.sessionId) ? 'Search stopped' : 'Search is no longer running')),
        list_searches: tool('List local search sessions.', noArgs, () =>
            text(JSON.stringify(searches.listSearchSessions()))),
        start_process: tool('Start a command configured by the local launcher.', z.strictObject({
            name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            timeout_ms: z.number().int().min(0).max(5_000).default(1_000),
        }), async args => text(JSON.stringify(await processes.start(args.name, args.timeout_ms)))),
        read_process_output: tool('Read output from a managed process session.', z.strictObject({
            pid, offset: position, length: pageSize,
        }), args => text(JSON.stringify(processes.read(args.pid, args.offset, args.length)))),
        force_terminate: tool('Terminate a managed process tree.', z.strictObject({ pid }),
            async args => text(await processes.stop(args.pid))),
        list_sessions: tool('List active managed process sessions.', noArgs, () => text(JSON.stringify(processes.list()))),
    };

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        if (!Object.prototype.hasOwnProperty.call(tools, params.name)) return { ...text('Unknown local tool'), isError: true };
        try {
            return await tools[params.name as keyof typeof tools].invoke(params.arguments ?? {});
        } catch (error) {
            return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
        }
    });
    async function dispose() {
        searches.dispose();
        await processes.dispose();
    }
    return { server, dispose };
}
