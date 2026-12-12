import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSearches, searchLimits } from '../dist/lean/searches.js';
import { createProcesses } from '../dist/lean/processes.js';

class FakeChild extends EventEmitter {
    stdin = new PassThrough();
    stdout = new PassThrough();
    stderr = new PassThrough();
    exitCode = null;
    signalCode = null;
    kills = 0;
    constructor(pid) {
        super();
        this.pid = pid;
    }
    kill() {
        this.kills++;
        return true;
    }
    close(code = 0, signal = null) {
        this.exitCode = code;
        this.signalCode = signal;
        this.emit('exit', code, signal);
        this.emit('close', code, signal);
    }
}

const root = fileURLToPath(new URL('.', import.meta.url));
const options = {
    rootPath: root, pattern: 'needle', searchType: 'content',
    literalSearch: true, maxResults: 2_000,
};
const code = expected => error => error.code === expected;
const row = (file, line, match = 'needle') => JSON.stringify({
    type: 'match', data: { path: { text: file }, line_number: line, lines: { text: match } },
}) + '\n';

function searchFixture(resolvePath = async () => root) {
    const children = [];
    const diagnostics = [];
    let fail = false;
    const searches = createSearches('fixture-rg', root, resolvePath, error => diagnostics.push(error), () => {
        const child = new FakeChild(fail ? undefined : children.length + 1);
        children.push(child);
        const spawnFailure = fail;
        queueMicrotask(() => {
            if (spawnFailure) {
                child.emit('error', new Error('synthetic private executable path'));
                child.close(2);
            } else child.emit('spawn');
        });
        return child;
    });
    return { searches, children, diagnostics, failNext(value) { fail = value; } };
}

test('search admission is charged before path I/O and shutdown forbids a pending spawn', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { searches, children } = searchFixture(() => gate);
    const starts = Array.from({ length: searchLimits.active }, () => searches.start(options));
    const results = Promise.all(starts.map(start => assert.rejects(start, code('SHUTTING_DOWN'))));
    assert.throws(() => searches.start(options), code('RESOURCE_LIMIT'));
    const shutdown = searches.dispose();
    assert.equal(searches.dispose(), shutdown);
    assert.throws(() => searches.start(options), code('SHUTTING_DOWN'));
    release(root);
    await results;
    await shutdown;
    assert.equal(children.length, 0);
});

test('search failure releases admission and retained sessions remain bounded', async () => {
    let rejectPath = true;
    const fixture = searchFixture(async () => {
        if (rejectPath) throw new Error('synthetic path rejection');
        return root;
    });
    const { searches, children } = fixture;
    for (let n = 0; n < searchLimits.active + 1; n++) await assert.rejects(searches.start(options), /synthetic path rejection/);
    rejectPath = false;
    fixture.failNext(true);
    for (let n = 0; n < searchLimits.active + 1; n++) await assert.rejects(searches.start(options), code('SEARCH_START_FAILED'));
    fixture.failNext(false);
    let first;
    for (let n = 0; n <= searchLimits.retained; n++) {
        const session = await searches.start(options);
        first ??= session.sessionId;
        children.at(-1).close(1);
    }
    assert.equal(searches.list().length, searchLimits.retained);
    assert.throws(() => searches.read(first, 0, 1), code('SEARCH_NOT_FOUND'));
    await searches.dispose();
});

test('search drops oversize records, pages by bytes and caps aggregate retention', async () => {
    const { searches, children } = searchFixture();
    const { sessionId } = await searches.start(options);
    const child = children[0];
    child.stdout.write('x'.repeat(searchLimits.recordBytes - 1));
    child.stdout.write('xx');
    child.stdout.write('\n');
    child.stdout.write(row(path.join(root, '..', 'private.txt'), 1));
    for (let n = 1; n <= 2_000; n++) child.stdout.write(row('long.txt', n, 'β'.repeat(256)));
    assert.equal(child.kills, 1);
    child.close(null, 'SIGKILL');
    const page = searches.read(sessionId, 0, 1_000);
    assert.equal(page.outcome, 'truncated');
    assert.equal(page.skippedRecords, 1);
    assert.equal(page.rows[0].line, 1);
    assert(page.nextOffset > 0);
    assert(Buffer.byteLength(JSON.stringify(page.rows)) <= searchLimits.pageBytes + 2);
    const following = searches.read(sessionId, page.nextOffset, 1);
    assert.equal(following.rows[0].line, page.rows.length + 1);
    assert(page.totalResults < 2_000);
    await searches.dispose();
});

test('stopping and timing out wait for child close before releasing admission', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { searches, children } = searchFixture();
    const sessions = await Promise.all(Array.from({ length: searchLimits.active }, () => searches.start({ ...options, timeout: 100 })));
    assert.equal(searches.stop(sessions[0].sessionId).outcome, 'stopped');
    t.mock.timers.tick(100);
    assert.throws(() => searches.start(options), code('RESOURCE_LIMIT'));
    assert.equal(searches.read(sessions[1].sessionId, 0, 1).outcome, 'timed_out');
    const shutdown = searches.dispose();
    assert(children.every(child => child.kills === 1));
    for (const child of children) child.close(null, 'SIGKILL');
    await shutdown;
});

test('a search kill failure remains visible after the child closes', async () => {
    const { searches, children, diagnostics } = searchFixture();
    const { sessionId } = await searches.start(options);
    children[0].kill = () => false;
    assert.throws(() => searches.stop(sessionId), code('TERMINATION_FAILED'));
    assert.equal(searches.read(sessionId, 0, 1).isComplete, false);
    children[0].close(2);
    await assert.rejects(searches.dispose(), code('TERMINATION_FAILED'));
    assert.equal(diagnostics.length, 1);
});

test('shutdown joins a pending process start and deduplicates process-tree termination', async () => {
    const child = new FakeChild(100);
    const policy = { root, commands: new Map([['hold', { executable: 'fixture-node', args: [], lifetimeMs: 60_000 }]]) };
    let calls = 0;
    let finish;
    const termination = new Promise(resolve => { finish = resolve; });
    const processes = createProcesses(policy, () => {}, () => child, () => {
        calls++;
        return termination;
    });
    const started = assert.rejects(processes.start('hold', 0), code('SHUTTING_DOWN'));
    const stopping = processes.stop(child.pid);
    const shutdown = processes.dispose();
    assert.equal(shutdown, processes.dispose());
    await assert.rejects(processes.start('hold', 0), code('SHUTTING_DOWN'));
    assert.equal(calls, 1);
    child.emit('spawn');
    child.close(null, 'SIGKILL');
    finish(true);
    await Promise.all([started, stopping, shutdown]);
});

test('process spawn and cleanup failures are observable', async () => {
    const broken = new FakeChild(undefined);
    const live = new FakeChild(101);
    const policy = { root, commands: new Map([['hold', { executable: 'fixture-node', args: [], lifetimeMs: 60_000 }]]) };
    const diagnostics = [];
    const children = [broken, live];
    const processes = createProcesses(policy, error => diagnostics.push(error), () => children.shift(), async () => false);
    const startFailure = assert.rejects(processes.start('hold', 0), code('PROCESS_START_FAILED'));
    broken.emit('error', new Error('synthetic private executable path'));
    broken.close(2);
    await startFailure;
    const start = processes.start('hold', 0);
    live.emit('spawn');
    await start;
    await assert.rejects(processes.stop(live.pid), code('TERMINATION_FAILED'));
    await assert.rejects(processes.dispose(), code('TERMINATION_FAILED'));
    live.close();
    assert.equal(diagnostics.length, 1);
});
