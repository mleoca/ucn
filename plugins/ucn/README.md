# UCN for Claude Code and Codex

Find definitions, trace callers, and identify tests affected by a change.
This plugin includes a navigation skill and a local MCP server configuration.
It requires a patched Node.js installation with `npx` on the client's PATH.
On first use, `npx` can download the pinned UCN package and its dependencies
from npm. Analysis runs locally and results go to your MCP client.

Install with `claude plugin install ucn --marketplace mleoca/ucn` or follow
the [Codex instructions](https://github.com/mleoca/ucn#ai-setup).
Open a new session and try asking “Use UCN to find the definition of
`parseConfig` and show its callers” with a function from your repository.

Enable the plugin only in trusted clients and projects. `npx` can run a
matching project dependency. For [untrusted repositories](https://github.com/mleoca/ucn#working-with-untrusted-repositories),
disable the plugin and use an absolute path to a trusted `ucn-mcp` executable.
