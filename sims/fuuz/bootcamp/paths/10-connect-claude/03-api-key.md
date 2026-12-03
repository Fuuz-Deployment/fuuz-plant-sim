---
title: Get your API key
minutes: 5
page: appUsers
deepLink: /system/accessControl/users
routeConfirmed: true
check: claude.apiKey
---
An API key belongs to an **API user**: a user that signs in with a key instead of a password. Fuuz creates API users
and their keys at the enterprise level, outside this tenant, so your instructor gives you yours. In this tenant the
API user shows in **App Users** with **Tenant Access Type** `apiAccess`.

What the key may do depends on the policies attached to its API user, in this tenant. Without a policy, Claude can
list the MCP tools but every call fails.

## Steps

1. Get your API key from your instructor. Keep it where you keep passwords.
2. Click **Open App Users**. Open your API user (Tenant Access Type `apiAccess`).
3. Open the **Attached Policies** tab. In the bootcamp sandbox it shows **Full Access Policy**. If the tab is empty,
   ask your instructor to attach it. (A tenant administrator clicks the link button on that tab and picks the policy.)
4. Check **Mark as done**.

## Keep the key secret

- Paste it only into the Fuuz extension (next step). Never into a chat with Claude, a file, a repository, a ticket or a
  Fuuz secret.
- The extension stores it in VS Code's secret storage. It never writes the key into Claude's settings files.
- If the key leaks, ask your instructor to revoke it and issue a new one.

## Why a policy change needs a new key

The permissions are bound when the key is issued. If your instructor attaches a policy after issuing your key, the
old key does not get it: ask for a new key and use **Replace API Key** in the extension.

## Outside the bootcamp

Full Access is fine for a sandbox. On a real tenant, give the API user only what the work needs: read and query on
`accessControl`, `configuration`, `dataModeling` and `orchestration`, the business modules it reads, and on MCP V2
environments `mcp:executeTool` on each `mcp:tool:system:<tool>` it may call. Add write, execute and deploy only where
Claude should build.

## You should see

Your API user in App Users, with a policy on **Attached Policies**.
