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

The read tool supports local text and line pagination. Writes produce UTF-8. Block edits accept valid UTF-8 and are limited to 10 MiB inputs. Search uses the supplied ripgrep binary and excludes document and raster image content by extension. File-name results and directory operations can still refer to those entries.

## Source verification and build layout

`verify-source.cjs` walks the local imports from the stdio entry, including the fuzzy-search worker. It checks the allowed external imports, tool inventory and MIT notice. The build reads that verified closure into a fresh staging directory, checks the compiler's emitted file list and places the result in `lean/dist`. The npm file allowlist contains the lean JavaScript, license and capability inventory. The full package continues to use the root build and entry point.

Dependency resolution and source verification do not qualify an executable. Building and launching this profile require a qualification environment with a reviewed Node.js installation, ripgrep binary and launcher configuration.
