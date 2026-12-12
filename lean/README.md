# Desktop Commander lean profile

The lean profile uses the Desktop Commander v0.3.5 local text, directory, search and process session code. It has its own private npm manifest, npm lockfile and stdio entry point. The upstream MIT notice ships with the package.

The tool registry is listed in [CAPABILITIES.json](CAPABILITIES.json). The profile has no HTTP listener, remote device enrollment, URL reads, setup scripts, document parsers, image processors, telemetry transport or upstream UI. The MCP SDK still declares dependencies used by its other transports. The lean entry imports the SDK server, types and stdio entry points.

## Launcher configuration

The launcher supplies one absolute path to a JSON configuration file. The configuration and executable files must be outside the workspace. Use a trusted ripgrep binary identified by an absolute path. Relative tool paths are resolved under the workspace root.

```json
{
  "root": "/absolute/path/to/workspace",
  "ripgrep": "/absolute/path/to/rg",
  "commands": {}
}
```

Each optional command has an absolute `executable` path, a fixed `args` array and an optional `lifetimeMs` limit. A client can request a configured command name, read managed output or stop a managed session. Command arguments, process input and arbitrary process IDs are unavailable to the client. Configure commands and their inputs as trusted code. The workspace checks are application-level controls, and the launcher remains responsible for OS isolation and network policy.

## Tool results and limits

- `read_file` returns a line page with `nextOffset` and `truncatedLines`. Reads and edits accept files up to 10 MiB and a text page holds up to 32 Ki UTF-16 code units. A long first line is clipped and its line index is reported. Writes produce UTF-8. Appends and edits are limited to 10 MiB of resulting content.
- `edit_block` reports `applied` after the write completes. `not_applied` includes a reason and sets `isError`. A count mismatch or fuzzy suggestion leaves the file unchanged. Only small inputs are eligible for the two-second fuzzy lookup.
- `list_directory` streams entries with a shared limit across the traversal of 512 entries, 64 KiB of encoded entries and a two-second traversal budget checked between filesystem calls. A capped list has `truncated: true`. Link entries are listed without recursion. `move_file` uses a native rename and reports cross-volume moves as errors.
- Search admits four pending or live starts and retains eight sessions. Each session can retain up to 2,000 rows and 256 KiB of encoded rows. Pages contain up to 64 KiB of encoded rows and use `nextOffset`. Oversize 16 KiB ripgrep records are dropped and counted. The session reports a partial, truncated, timed-out or stopped result when applicable. The combined stdout and stderr processing budget is 16 MiB per search. Positive file-name filters support common simple globs such as `*.ts` and `**/*.ts`.
- Search uses the supplied ripgrep executable and excludes document and raster image content by extension. File-name results and directory operations can refer to those entries. Search results name paths relative to the workspace.
- The server admits eight concurrent tool calls and serializes workspace mutations by rejecting overlapping requests with `RESOURCE_LIMIT`. It accepts four live managed command children and keeps output for up to 16 completed command sessions. Stdio rejects frames exceeding 8 MiB.

Tool errors return a fixed code in `structuredContent`. Set `DC_LEAN_DIAGNOSTICS=1` in the engine environment to enable bounded local stderr diagnostics. Treat that stream as operator-only because underlying errors can contain paths. Approved command recipes control the contents of their own output.

## Native launcher verification

Use a least-privilege worker identity and test filesystem and network enforcement independently of the tool schemas and path checks. Review the exact runtime, commands, fixed arguments, dynamic-library dependencies and cleanup utilities, including their resolved paths and writable ancestors. Protect the launcher configuration and executable directories from the worker identity. Supply a deliberate environment with trusted search paths and an owned, confined temporary directory. Verify effective inheritance of handles, privileges, environment variables and network capabilities.

On Windows, put the worker in a kill-on-close Job Object at creation and verify that every descendant stays in the job. Evaluate process count and memory limits under pressure, and verify cleanup after normal exit, disconnect, termination failure and launcher crash. Test permitted workspace operations and OS-enforced denial against owned synthetic filesystem and network fixtures. Capture positive network policy evidence for denied traffic. A connection timeout or refusal alone is inconclusive.

## Source verification and build layout

`verify-source.cjs` walks the local imports from the stdio entry, including the fuzzy-search worker. It checks the allowed external imports, tool inventory and MIT notice. The build reads that verified closure into a fresh staging directory, checks the compiler's emitted file list and places the result in `lean/dist`. The npm file allowlist contains the lean JavaScript, license and capability inventory. The full package continues to use the root build and entry point.

Dependency resolution and source verification do not qualify an executable. Building and launching this profile require a qualification environment with a reviewed Node.js installation, ripgrep binary and launcher configuration.

The test source under `lean/test` is outside the package file allowlist. After an approved isolated build, run the fixtures against its emitted tree with `node --test lean/test/lifecycle.test.mjs lean/test/stdio.test.mjs` from the repository root. Provide absolute `LEAN_TEST_SCRATCH` and `LEAN_TEST_RIPGREP` paths to the stdio fixture. The former must be an approved synthetic scratch directory. The latter must identify the reviewed ripgrep binary.
