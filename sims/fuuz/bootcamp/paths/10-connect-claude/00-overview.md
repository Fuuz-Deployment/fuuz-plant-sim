---
course: claude
number: 10
courseTitle: Connect Claude to your tenant
summary: Connect Claude to this tenant through the Fuuz extension for VS Code and an API key, then ask it about your own bootcamp progress and how long each course took you.
sims: []
packages: []
prereqs: [claude.tools]
title: What you will build
minutes: 3
check: self.read
---
Claude can read and build in a Fuuz tenant through the tenant's MCP server (Model Context Protocol). In this course
you connect it, check that it works, and ask it questions about data that is already here: your Bootcamp 301 progress.

The pieces:

| Piece | What it does |
|---|---|
| Fuuz for VS Code | Holds your connection to the tenant. It stores the API key in VS Code's secret storage and runs a small local proxy that adds the key to every MCP call. |
| API key | Lets the extension, and through it Claude, call the tenant as an **API user**. The API user's policies decide what Claude may read and change. |
| Claude Code | The assistant. The extension registers the tenant's MCP server with it, so Claude sees tools such as `system_query_model` and `system_list_models`. |

By the end, Claude answers questions like "how long did each course take me?" from the `BootcampProgress` rows, and
you save that calculation in the tenant as a reusable script.

Course 11, **Enterprise meets plant floor**, builds on this connection: there Claude builds models and flows for you.

> Note: Claude works as the API user, not as you. Everything it creates shows that user as the creator, and every
> question about "my" progress has to name you (your email), because Claude cannot tell who is typing.
