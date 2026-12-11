const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { verifySource, sourceRoot } = require('./verify-source.cjs');

const staging = path.join(__dirname, '.build');
const destination = path.join(__dirname, 'dist');
const sourceFiles = verifySource();
assert(!fs.existsSync(staging) && !fs.existsSync(destination), 'Move existing lean .build and dist directories before building.');
fs.mkdirSync(staging);

try {
    for (const file of sourceFiles) {
        const target = path.join(staging, 'src', file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(sourceRoot, file), target);
    }

    const config = ts.getParsedCommandLineOfConfigFile(path.join(__dirname, 'tsconfig.json'), {}, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); },
    });
    const program = ts.createProgram(config.fileNames, config.options);
    const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)];
    if (diagnostics.length) {
        throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
            getCanonicalFileName: file => file, getCurrentDirectory: () => __dirname, getNewLine: () => '\n',
        }));
    }
    const result = program.emit();
    assert(!result.emitSkipped && !result.diagnostics.length, 'Lean TypeScript compilation failed');

    const output = path.join(staging, 'dist');
    const expected = sourceFiles.map(file => file.replace(/\.ts$/, '.js')).sort();
    const actual = fs.readdirSync(output, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => path.relative(output, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .sort();
    assert.deepEqual(actual, expected, 'Lean build emitted unexpected files');
    fs.chmodSync(path.join(output, 'lean', 'index.js'), 0o755);
    fs.renameSync(output, destination);
} finally {
    fs.rmSync(staging, { recursive: true, force: true });
}
