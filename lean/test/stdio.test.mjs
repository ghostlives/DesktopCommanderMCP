import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const inventory = JSON.parse(await fs.readFile(new URL('../CAPABILITIES.json', import.meta.url), 'utf8'));
const engine = fileURLToPath(new URL('../dist/lean/index.js', import.meta.url));
const recipe = fileURLToPath(new URL('./fixtures/recipe.mjs', import.meta.url));
const scratch = process.env.LEAN_TEST_SCRATCH;
const ripgrep = process.env.LEAN_TEST_RIPGREP;

async function until(read, accept) {
    const deadline = performance.now() + 5_000;
    do {
        const value = await read();
        if (accept(value)) return value;
        await delay(10);
    } while (performance.now() < deadline);
    assert.fail('Fixture did not reach its expected state');
}

test('lean MCP stdio contract and owned fixtures', { timeout: 60_000 }, async t => {
    assert(path.isAbsolute(scratch ?? '') && path.isAbsolute(ripgrep ?? ''),
        'Supply an approved synthetic scratch root and a reviewed absolute ripgrep executable');
    const base = await fs.mkdtemp(path.join(await fs.realpath(scratch), 'lean-fixture-'));
    t.after(() => fs.rm(base, { recursive: true, force: true }));
    const root = path.join(base, 'workspace');
    const configFile = path.join(base, 'launcher.json');
    const outside = path.join(base, 'outside-sentinel.txt');
    await fs.mkdir(root);
    await fs.writeFile(outside, 'synthetic outside sentinel');
    await fs.writeFile(configFile, JSON.stringify({
        root, ripgrep,
        commands: Object.fromEntries(['lines', 'hold'].map(mode => [
            mode, { executable: process.execPath, args: [recipe, mode], lifetimeMs: 30_000 },
        ])),
    }));
    const transport = new StdioClientTransport({ command: process.execPath, args: [engine, configFile], stderr: 'pipe' });
    const client = new Client({ name: 'lean-stdio-fixture', version: '1' });
    try {
        await client.connect(transport);
        const listed = await client.listTools();
        assert.deepEqual(listed.tools.map(tool => tool.name).sort(), Object.keys(inventory.tools).sort());
        for (const tool of listed.tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);

        const call = (name, args = {}) => client.callTool({ name, arguments: args });
        async function ok(name, args) {
            const result = await call(name, args);
            assert(!result.isError, JSON.stringify(result));
            return result.structuredContent;
        }
        async function denied(name, args, code) {
            const result = await call(name, args);
            assert.equal(result.isError, true, name);
            assert.deepEqual(result.structuredContent, { code }, name);
            const payload = JSON.stringify(result);
            assert(payload.length < 512);
            assert(!payload.includes('outside-sentinel'));
            assert(!payload.includes(JSON.stringify(base).slice(1, -1)));
        }

        await denied('unknown_tool', {}, 'UNKNOWN_TOOL');
        await denied('read_file', { path: 'https://example.invalid/private' }, 'PATH_DENIED');
        await denied('read_file', { path: outside }, 'PATH_DENIED');
        await denied('read_file', { path: 'x', url: 'forbidden' }, 'INVALID_ARGUMENTS');
        await denied('write_file', { path: 'x', content: 'x'.repeat(1_000_001) }, 'INVALID_ARGUMENTS');
        await denied('create_directory', { path: '../outside' }, 'PATH_DENIED');
        await denied('list_directory', { path: 'missing' }, 'NOT_FOUND');
        await denied('move_file', { source: '.', destination: 'forbidden' }, 'PATH_DENIED');
        await denied('start_search', { path: '.', pattern: '' }, 'INVALID_ARGUMENTS');
        await denied('get_more_search_results', { sessionId: 'missing' }, 'SEARCH_NOT_FOUND');
        await denied('stop_search', { sessionId: 'missing' }, 'SEARCH_NOT_FOUND');
        await denied('list_searches', { extra: true }, 'INVALID_ARGUMENTS');
        await denied('start_process', { name: 'missing' }, 'COMMAND_NOT_FOUND');
        await denied('start_process', { name: 'hold', args: ['caller input'] }, 'INVALID_ARGUMENTS');
        await denied('read_process_output', { pid: 0 }, 'INVALID_ARGUMENTS');
        await denied('force_terminate', { pid: 2_147_483_647 }, 'PROCESS_NOT_FOUND');
        await denied('list_sessions', { extra: true }, 'INVALID_ARGUMENTS');

        await ok('create_directory', { path: 'nested/sub' });
        const original = 'café\r\nneedle\r\ncafé\r\nneedle\r\n';
        const originalPath = path.join(root, 'nested', 'input.txt');
        await ok('write_file', { path: 'nested/input.txt', content: original });
        await ok('write_file', { path: 'nested/input.txt', content: 'tail\r\n', mode: 'append' });
        const withTail = original + 'tail\r\n';
        const first = await ok('read_file', { path: 'nested/input.txt', length: 2 });
        assert.deepEqual(first.lines, ['café', 'needle']);
        assert.equal(first.nextOffset, 2);
        assert.deepEqual((await ok('read_file', { path: 'nested/input.txt', offset: -1 })).lines, ['tail']);

        async function edit(oldString, newString, expected = 1) {
            return call('edit_block', {
                file_path: 'nested/input.txt', old_string: oldString,
                new_string: newString, expected_replacements: expected,
            });
        }
        const mismatch = await edit('needle', 'inserted');
        assert.equal(mismatch.isError, true);
        assert.deepEqual(mismatch.structuredContent, { outcome: 'not_applied', reason: 'count_mismatch', expected: 1, actual: 2 });
        assert.equal(await fs.readFile(originalPath, 'utf8'), withTail);

        const fuzzy = await edit('needlee', 'inserted');
        assert.equal(fuzzy.isError, true);
        assert.equal(fuzzy.structuredContent.reason, 'fuzzy_suggestion');
        assert.equal(await fs.readFile(originalPath, 'utf8'), withTail);

        const noMatch = await edit('ZZZZZZZZZZZZZZZZZZZZ', 'inserted');
        assert.equal(noMatch.isError, true);
        assert.equal(noMatch.structuredContent.reason, 'no_match');
        assert.equal(await fs.readFile(originalPath, 'utf8'), withTail);

        const applied = await edit('café\nneedle', 'café\nneedle!', 2);
        assert.equal(applied.isError, false);
        assert.deepEqual(applied.structuredContent, { outcome: 'applied', replacements: 2 });
        assert.equal(await fs.readFile(originalPath, 'utf8'), withTail.replaceAll('needle', 'needle!'));

        await ok('move_file', { source: 'nested/input.txt', destination: 'nested/final.txt' });
        await denied('read_file', { path: 'nested/input.txt' }, 'NOT_FOUND');
        const tree = await ok('list_directory', { path: '.', depth: 3 });
        assert(tree.entries.some(entry => entry.name === 'nested/final.txt' && entry.kind === 'file'));
        assert.equal(tree.truncated, false);

        await fs.mkdir(path.join(root, 'wide'));
        for (let i = 0; i < 513; i++) await fs.writeFile(path.join(root, 'wide', `file-${i}`), '');
        for (let i = 0; i < 2; i++) {
            const wide = await ok('list_directory', { path: 'wide', depth: 1 });
            assert.equal(wide.entries.length, 512);
            assert.equal(wide.truncated, true);
        }
        await fs.writeFile(path.join(root, 'hidden.pdf'), 'needle');
        await fs.writeFile(path.join(root, 'binary.txt'), Buffer.alloc(512));
        await denied('read_file', { path: 'hidden.pdf' }, 'UNSUPPORTED_FILE');
        await denied('start_search', { path: 'hidden.pdf', pattern: 'needle' }, 'UNSUPPORTED_FILE');
        await denied('write_file', { path: 'binary.txt', content: 'replacement' }, 'UNSUPPORTED_FILE');

        await fs.writeFile(path.join(root, 'long.txt'), 'needle ' + 'q'.repeat(100_000) + '\nneedle short\n');
        const long = await ok('read_file', { path: 'long.txt' });
        assert.deepEqual(long.truncatedLines, [0]);
        assert.equal(long.nextOffset, 1);
        assert.deepEqual((await ok('read_file', { path: 'long.txt', offset: 1 })).lines, ['needle short']);

        // A valid file below the byte cap can have more than one million lines.
        await fs.writeFile(path.join(root, 'dense.txt'), 'x\n'.repeat(1_000_001) + 'tail\n');
        const dense = await ok('read_file', { path: 'dense.txt', offset: 1_000_000, length: 1 });
        assert.deepEqual(dense.lines, ['x']);
        assert.equal(dense.nextOffset, 1_000_001);
        const denseTail = await ok('read_file', { path: 'dense.txt', offset: dense.nextOffset, length: 1 });
        assert.deepEqual(denseTail.lines, ['tail']);
        assert.equal(denseTail.nextOffset, null);
        assert.deepEqual((await ok('read_file', { path: 'dense.txt', offset: -1_000_001, length: 1 })).lines, ['x']);
        await denied('read_file', { path: 'dense.txt', offset: 10 * 1024 * 1024 + 1 }, 'INVALID_ARGUMENTS');
        await denied('read_file', { path: 'dense.txt', offset: -(10 * 1024 * 1024 + 1) }, 'INVALID_ARGUMENTS');
        await denied('get_more_search_results', { sessionId: 'missing', offset: 1_000_001 }, 'INVALID_ARGUMENTS');
        await denied('read_process_output', { pid: 1, offset: 1_000_001 }, 'INVALID_ARGUMENTS');

        const search = await ok('start_search', { path: 'nested', pattern: 'needle' });
        const page = offset => ok('get_more_search_results', { sessionId: search.sessionId, offset, length: 1 });
        const p1 = await until(() => page(0), result => result.isComplete);
        const p2 = await page(p1.nextOffset);
        assert.deepEqual([p1.rows[0].line, p2.rows[0].line], [2, 4]);
        assert.equal(p2.nextOffset, null);
        assert((await ok('list_searches')).sessions.some(session => session.sessionId === search.sessionId));
        assert.equal((await ok('stop_search', { sessionId: search.sessionId })).outcome, 'completed');

        const oversized = await ok('start_search', { path: 'long.txt', pattern: 'needle' });
        const partial = await until(
            () => ok('get_more_search_results', { sessionId: oversized.sessionId }), result => result.isComplete,
        );
        assert.equal(partial.outcome, 'partial');
        assert.equal(partial.skippedRecords, 1);
        assert.deepEqual(partial.rows.map(row => row.line), [2]);

        const invalidRegex = await ok('start_search', { path: 'nested', pattern: '[', literalSearch: false });
        const regexFailure = await until(
            () => call('get_more_search_results', { sessionId: invalidRegex.sessionId }),
            result => result.structuredContent.isComplete,
        );
        assert.equal(regexFailure.isError, true);
        assert.equal(regexFailure.structuredContent.code, 'SEARCH_FAILED');
        assert(!JSON.stringify(regexFailure).includes(JSON.stringify(base).slice(1, -1)));

        const filenames = await ok('start_search', { path: 'nested', pattern: 'final.txt', searchType: 'files', filePattern: '*.txt' });
        const names = await until(
            () => ok('get_more_search_results', { sessionId: filenames.sessionId }), result => result.isComplete,
        );
        assert.deepEqual(names.rows.map(row => row.file.split(path.sep).join('/')), ['nested/final.txt']);

        const lines = await ok('start_process', { name: 'lines', timeout_ms: 1_000 });
        await until(
            () => ok('read_process_output', { pid: lines.pid, offset: 2, length: 1 }),
            page => page.isComplete && page.lines.includes('third'),
        );
        const output = await ok('read_process_output', { pid: lines.pid, length: 2 });
        assert.deepEqual(output.lines, ['alpha', 'βeta']);
        assert.deepEqual((await ok('read_process_output', { pid: lines.pid, offset: 2, length: 1 })).lines, ['third']);

        const hold = await ok('start_process', { name: 'hold', timeout_ms: 0 });
        assert((await ok('list_sessions')).sessions.some(session => session.pid === hold.pid));
        await until(() => ok('read_process_output', { pid: hold.pid, offset: -1 }), page => page.lines.includes('ready'));
        assert.equal((await ok('force_terminate', { pid: hold.pid })).outcome, 'terminated');
        assert(!(await ok('list_sessions')).sessions.some(session => session.pid === hold.pid));
        assert.equal(await fs.readFile(outside, 'utf8'), 'synthetic outside sentinel');
    } finally {
        await client.close();
    }
});
