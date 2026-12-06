\# Step 03 - Resources and Prompts



\## MCP Primitives



\### Tools

Tools allow an AI model to perform actions.

\- list\_notes

\- get\_note

\- create\_note

\- delete\_note



\### Resources

Resources provide read-only data through URIs.

\- Resource template: note://{id}

\- Notes can be listed and read using the resource template.



\### Prompts

Prompts provide reusable instructions for AI applications.

\- Prompt: summarize\_notes

\- Optional argument: tag

\- Helps summarize customer notes and follow-up actions.



\## Feature Classification



\- Customer note creation and deletion: Tools

\- Reading a note through note://{id}: Resource

\- Summarizing notes: Prompt



\## Why Prompts Are Not Always Used



Prompts depend on client support and often require users to select them manually. Different MCP clients may expose prompts differently.



\## MCP Skills



MCP Skills provide reusable instructions and workflows that an AI agent can load when relevant. They differ from prompts because they can guide broader, repeatable workflows.



\## Testing



\- All four tools tested using MCP Inspector.

\- Resource template tested by creating and reading a note.

\- summarize\_notes prompt tested successfully.

\- Worker deployed successfully to Cloudflare.



\## Deployment



https://learn-mcp-step-03.syeda-rohab.workers.dev

