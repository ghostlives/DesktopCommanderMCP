if (process.argv[2] === 'lines') {
    process.stdout.write('alpha\nβeta\nthird\n');
} else if (process.argv[2] === 'hold') {
    // The test releases this process through the managed stop API.
    process.stdout.write('ready\n');
    setInterval(() => {}, 60_000);
} else {
    process.exitCode = 2;
}
