---
title: Register the tenant with Claude
minutes: 5
check: claude.registered
---
Claude reads its own MCP settings, not VS Code's. By default (the setting `fuuz.claudeAutoRegister` is
`userAndDesktop`) the extension writes an entry for the active connection into Claude Code's user settings
(`~/.claude.json`) and into Claude Desktop's settings.

The entry points Claude at a proxy on your own PC, `http://127.0.0.1:39517`, with the header
`Authorization: Bearer ${secret:fuuz-<enterprise>-<tenant>}`. That is a placeholder: the extension's secrets service
fills in the key for each call. The key itself is never written to disk.

## Steps

1. Open the Command Palette (Ctrl+Shift+P) and run **Fuuz: Start Secrets Service**. When Windows or the extension
   asks whether to allow it, click **Allow**. Keep VS Code open while you use Claude: the proxy runs inside it.
2. If Claude Code does not list the tenant in the next step, run **Fuuz: Register MCP Server with Claude**.
3. Restart Claude so it reads its settings again: reload the VS Code window (**Developer: Reload Window**), or quit
   and restart `claude` in the terminal.
4. In Claude Code, type `/mcp`. The Fuuz server for `bootcamp301Sandbox` shows as connected, with its tools.
5. Check **Mark as done**.

## The plugin, another way in

The Fuuz SDK also ships as a Claude Code plugin with skills for building on Fuuz. In a terminal:

```
claude plugin marketplace add Fuuz-Platform/fuuz-sdk
claude plugin install fuuz-sdk@fuuz
```

Then run `/fuuz-sdk:doctor` in Claude Code: it checks the connection end to end.

## You should see

`/mcp` lists the Fuuz server as connected.

## If it does not work

- **The server shows failed or "connection refused"**: the secrets service is not running. Start it (step 1) and
  restart Claude.
- **Port 39517 is in use**: another program holds it. Change `fuuz.secrets.proxy.port` in VS Code's settings, run
  **Register MCP Server with Claude** again and restart Claude.
- **You use a project `.mcp.json`**: commit `.vscode/mcp.json` if you like, it holds no key. Add `.fuuz/` to
  `.gitignore`.
