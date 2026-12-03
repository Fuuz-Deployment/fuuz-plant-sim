---
title: Add the connection in VS Code
minutes: 5
check: claude.connection
---
The extension reads the tenant, the enterprise and the environment out of the key, checks the key against the
tenant's MCP server, and stores it.

## Steps

1. In VS Code, click the Fuuz icon in the activity bar.
2. Click **Add Connection by API Key** (or open the Command Palette with Ctrl+Shift+P and run
   **Fuuz: Add Connection by API Key**).
3. Paste your API key and press Enter.
4. The new connection shows the tenant `bootcamp301Sandbox`, the enterprise and the environment `build`. Make it the
   active connection if it is not.
5. Expand **Endpoints** and click **Test endpoints**. Each endpoint gets a badge:

   | Endpoint | Address |
   |---|---|
   | MCP | `https://api.build.mfgx.fuuz.app/mcp` |
   | Flow execution | `https://api.build.mfgx.fuuz.app/orchestration/executeFlow` |
   | Webhook | `https://api.build.mfgx.fuuz.app/webhook/post/{topic}` |

6. Next to **MCP Tools** the extension shows the MCP generation: `MCP V2 · 2025-06-18`.
7. Expand **Application** and **System Data Models**. Under Bootcamp 301 you find `BootcampCourse`, `BootcampStep`,
   `BootcampProgress` and `BootcampEvidence`.
8. Check **Mark as done**.

## You should see

A green MCP badge, `MCP V2`, and the Bootcamp 301 models listed under the connection.

## If it does not work

- **401**: the key is wrong, expired or deactivated. Ask for a new one and use **Replace API Key**.
- **Only "MCP Tools" shows, and "Couldn't load some resources"**: the API user has no policy here. Expand that node,
  or open **View > Output > Fuuz**: it names the permission that is missing. Once the policy is attached, get a new
  key, **Replace API Key**, then **Sync Tenant Data**.
- **"Permission denied: calling this tool requires 'mcp:executeTool'"**: an MCP V2 environment also checks a policy
  per tool. Ask for that permission on the API user.
