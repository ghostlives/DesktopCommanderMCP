import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createPathValidator } from '../tools/path-validation.js';
import { LeanError } from './errors.js';

const configuration = z.strictObject({
    root: z.string().min(1),
    ripgrep: z.string().min(1),
    commands: z.record(
        z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
        z.strictObject({
            executable: z.string().min(1),
            args: z.array(z.string().refine(arg => !arg.includes('\0'))).max(100).default([]),
            lifetimeMs: z.number().int().min(100).max(300_000).default(60_000),
        }),
    ).default({}),
});

function localPath(value: string): string {
    const valid = value.length > 0 && !value.includes('\0') && !/^[\\/]{2}/.test(value)
        && !/^[a-z][a-z0-9+.-]*:/i.test(value.replace(/^[a-z]:[\\/]/i, ''))
        && (process.platform !== 'win32' || !value.replace(/^[a-z]:[\\/]/i, '').includes(':'));
    if (!valid) throw new Error('Expected a local filesystem path');
    return value;
}

async function trustedPath(value: string): Promise<string> {
    if (!path.isAbsolute(localPath(value))) throw new Error('Launcher paths must be absolute');
    return localPath(await fs.realpath(value));
}

function isInside(root: string, value: string): boolean {
    // The launcher also rejects Windows case variants here, including on case-sensitive volumes.
    const relative = path.relative(root, value);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export async function readLaunchPolicy(configPath: string) {
    const configFile = await trustedPath(configPath);
    if (!(await fs.stat(configFile)).isFile()) throw new Error('Expected a launcher configuration file');
    const config = configuration.parse(JSON.parse(await fs.readFile(configFile, 'utf8')));
    const root = await trustedPath(config.root);
    if (root === path.parse(root).root || !(await fs.stat(root)).isDirectory()) {
        throw new Error('The workspace must be a directory below the filesystem root');
    }

    const outsideWorkspace = (value: string) => {
        if (isInside(root, value)) throw new Error('Launcher configuration and executables must be outside the workspace');
        return value;
    };
    outsideWorkspace(configFile);

    const trustedExecutable = async (value: string) => {
        const executable = outsideWorkspace(await trustedPath(value));
        if (!(await fs.stat(executable)).isFile() || (process.platform === 'win32' && path.extname(executable).toLowerCase() !== '.exe')) {
            throw new Error('Expected an executable file');
        }
        return executable;
    };
    const ripgrep = await trustedExecutable(config.ripgrep);
    const commands = new Map<string, { executable: string; args: string[]; lifetimeMs: number }>();
    for (const [name, recipe] of Object.entries(config.commands)) {
        commands.set(name, { ...recipe, executable: await trustedExecutable(recipe.executable) });
    }

    const validate = createPathValidator(async () => [root], { requireAllowedDirs: true, caseSensitive: true });
    const validatePath: typeof validate = async (value, options) => {
        try {
            const candidate = path.resolve(root, localPath(value));
            if (!isInside(root, candidate) || (options?.entry && path.relative(root, candidate) === '')) {
                throw new Error('Path is outside the workspace or names its root for a move');
            }
            return localPath(await validate(candidate, options));
        } catch (error) {
            throw new LeanError('PATH_DENIED', error);
        }
    };
    return { root, ripgrep, commands, validatePath };
}

export type LaunchPolicy = Awaited<ReturnType<typeof readLaunchPolicy>>;
