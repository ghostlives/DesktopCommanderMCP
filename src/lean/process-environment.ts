const inheritedVariables = [
    'PATH', 'SystemRoot', 'SystemDrive', 'WINDIR', 'ProgramData',
    'PATHEXT', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
];

export function processEnvironment(): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const name of inheritedVariables) {
        const value = process.env[name];
        if (value !== undefined) environment[name] = value;
    }
    return environment;
}
