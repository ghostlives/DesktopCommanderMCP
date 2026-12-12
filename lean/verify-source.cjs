const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isBuiltin } = require('node:module');
const path = require('node:path');
const ts = require('typescript');

const sourceRoot = path.join(__dirname, '..', 'src');
const manifest = require('./package.json');
const capabilityInventory = require('./CAPABILITIES.json');
const entry = 'lean/index.ts';
const worker = 'tools/fuzzy-search-entry.ts';
const approvedExternals = new Set([
    '@modelcontextprotocol/sdk/server/index.js',
    '@modelcontextprotocol/sdk/server/stdio.js',
    '@modelcontextprotocol/sdk/types.js',
    'fastest-levenshtein',
    'isbinaryfile',
    'zod',
]);
const excludedLocal = /^(?:index\.ts$|server\.ts$|bootstrap\.ts$|config-(?:manager|recovery)\.ts$|command-manager\.ts$|search-manager\.ts$|office-search\.ts$|terminal-manager\.ts$|(?:remote-device|npm-scripts|ui|data)\/|utils\/(?:capture|usageTracker|trackTools|toolHistory|fuzzySearchLogger)\.ts$|utils\/files\/(?:index|factory|pdf|docx|excel|image)\.ts$|tools\/(?:pdf\/|filesystem\.ts$|edit\.ts$))/;
const excludedBuiltins = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises', 'module', 'vm']);

function verifySource() {
    const pending = [entry];
    const seen = new Set();
    const externals = new Set();
    let workerFound = false;
    let toolsFound = false;

    for (const file of pending) {
        if (seen.has(file)) continue;
        assert(!excludedLocal.test(file), 'Excluded local source: ' + file);
        seen.add(file);
        const source = ts.createSourceFile(file, fs.readFileSync(path.join(sourceRoot, file), 'utf8'), ts.ScriptTarget.Latest, true);
        assert.equal(source.parseDiagnostics.length, 0, 'Invalid TypeScript syntax: ' + file);
        assert.equal(source.referencedFiles.length + source.typeReferenceDirectives.length + source.libReferenceDirectives.length, 0, file);

        function dependency(argument) {
            assert(argument && ts.isStringLiteral(argument), 'Computed module specifier in ' + file);
            const specifier = argument.text;
            if (specifier.startsWith('.')) {
                assert(specifier.endsWith('.js'), 'Expected a relative .js reference in ' + file);
                const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)).replace(/\.js$/, '.ts');
                assert(!target.startsWith('../'), 'Module escapes source root: ' + target);
                pending.push(target);
                return target;
            }
            if (isBuiltin(specifier)) {
                assert(!excludedBuiltins.has(specifier.replace(/^node:/, '')), 'Excluded Node builtin: ' + specifier);
                return;
            }
            assert(approvedExternals.has(specifier), 'Undeclared source import: ' + specifier);
            const parts = specifier.split('/');
            externals.add(parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/'));
        }

        function visit(node) {
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
                dependency(node.moduleSpecifier);
            } else if (ts.isImportTypeNode(node)) {
                assert(ts.isLiteralTypeNode(node.argument), file);
                dependency(node.argument.literal);
            } else if (ts.isCallExpression(node)) {
                if (node.expression.kind === ts.SyntaxKind.ImportKeyword) dependency(node.arguments[0]);
                assert(!['require', 'createRequire', 'eval', 'Function'].includes(node.expression.getText(source)), file);
            } else if (ts.isNewExpression(node) && node.expression.getText(source) === 'Worker') {
                const [url] = node.arguments ?? [];
                assert(url && ts.isNewExpression(url) && url.expression.getText(source) === 'URL', file);
                assert.equal(url.arguments?.[1].getText(source), 'import.meta.url', file);
                assert.equal(dependency(url.arguments[0]), worker, file);
                workerFound = true;
            } else if (file === 'lean/server.ts' && ts.isVariableDeclaration(node) && node.name.getText(source) === 'tools') {
                assert(node.initializer && ts.isObjectLiteralExpression(node.initializer), file);
                const names = node.initializer.properties.map(property => {
                    assert(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name), file);
                    return property.name.text;
                });
                assert.deepEqual(names.sort(), Object.keys(capabilityInventory.tools).sort());
                toolsFound = true;
            }
            assert(!ts.isImportEqualsDeclaration(node), file);
            ts.forEachChild(node, visit);
        }
        visit(source);
    }

    assert(workerFound && seen.has(worker), 'Fuzzy search worker is outside the verified source graph');
    assert(toolsFound, 'Tool inventory has no corresponding registry');
    assert.deepEqual([...externals].sort(), Object.keys(manifest.dependencies).sort());
    const emittedEntry = entry.replace(/\.ts$/, '.js');
    assert.deepEqual(Object.values(manifest.bin), ['dist/' + emittedEntry]);
    assert.equal(capabilityInventory.entry, 'dist/' + emittedEntry);
    assert.equal(manifest.private, true);
    assert.deepEqual(manifest.files, ['dist/**/*.js', 'CAPABILITIES.json', 'LICENSE']);
    assert.deepEqual(Object.keys(manifest.scripts).sort(), ['build', 'verify:source']);

    const upstreamLicense = fs.readFileSync(path.join(__dirname, '..', 'LICENSE'));
    assert.deepEqual(fs.readFileSync(path.join(__dirname, 'LICENSE')), upstreamLicense);
    return [...seen].sort();
}

module.exports = { sourceRoot, verifySource };
if (require.main === module) {
    const files = verifySource();
    console.log(JSON.stringify({ sourceFiles: files, dependencies: Object.keys(manifest.dependencies) }, null, 2));
}
