---
title: First prompts
minutes: 6
check: claude.firstPrompts
---
Start with questions that only read. Claude asks before it calls a tool: read what it wants to call, then allow it.
Copy each prompt into Claude Code.

## Steps

1. Ask what Claude is connected to:

   ```
   Using the Fuuz MCP tools, tell me which Fuuz tenant and environment you are connected to, and list the MCP tools you can use, one line each.
   ```

2. Ask about the bootcamp's own data models:

   ```
   List the data models in the Fuuz module Bootcamp 301 (id bootcamp301). For each, give one line on what it holds and name its key fields.
   ```

3. Ask for the course catalog:

   ```
   Query BootcampCourse and list the courses by number with their title, number of steps (stepCount) and estimated minutes.
   ```

4. Check **Mark as done**.

## You should see

- Tenant `bootcamp301Sandbox` on the `build` environment, and tools such as `system_query_model`,
  `system_list_models` and `system_validate_graphql_statement`.
- The four Bootcamp models (and any your colleagues built).
- Twelve courses: eleven from **Print a label** to **Enterprise meets plant floor**, and the extra-credit EDI course.

## If it does not work

- **Claude answers from memory instead of calling a tool**: say "use the Fuuz MCP tools". If it has no Fuuz tools,
  go back to step 5.
- **"not authorized to execute the query action"**: the API user lacks read on that module. See step 3.
