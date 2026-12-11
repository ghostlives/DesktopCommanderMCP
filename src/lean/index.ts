#!/usr/bin/env node
import { FilteredStdioServerTransport } from '../custom-stdio.js';
import { readLaunchPolicy } from './policy.js';
import { createLocalServer } from './server.js';

if (process.argv.length !== 3) throw new Error('Supply the absolute path to a local launcher configuration');

const policy = await readLaunchPolicy(process.argv[2]);
const { server, dispose } = createLocalServer(policy);
const transport = new FilteredStdioServerTransport();
globalThis.mcpTransport = transport;
server.oninitialized = () => transport.enableNotifications();
server.onclose = () => { void dispose(); };

async function shutdown() {
    await dispose();
    await server.close();
    transport.cleanup();
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
await server.connect(transport);
