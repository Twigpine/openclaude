# Headless gRPC Server

OpenClaude can be run as a headless gRPC service, allowing you to integrate
its agentic capabilities (tools, bash, file editing) into other applications,
CI/CD pipelines, or custom user interfaces. The server uses bidirectional
streaming to send real-time text chunks, tool calls, and request permissions
for sensitive commands.

## 1. Start the gRPC server

Start the core engine as a gRPC service on `localhost:50051`:

```bash
npm run dev:grpc
```

### Configuration

| Variable | Default | Description |
|-----------|-------------|------------------------------------------------|
| `GRPC_PORT` | `50051` | Port the gRPC server listens on |
| `GRPC_HOST` | `localhost` | Bind address. Restrict access to authorized peers. |

The gRPC listener does not authenticate clients. Use it in an environment
where only authorized peers can reach it. Tool confirmation occurs over
the client stream, and approved tools use the server operator's credentials.

Chats load MCP configuration and project approvals for their
`working_directory`, which defaults to the server's current directory.
Project `.mcp.json` servers require explicit approval through user, flag,
managed, or trusted workspace-local settings. Shared project settings can
reject servers. Trust the workspace through the CLI before running stdio
MCP servers or MCP header helpers in the chat directory. Workspace settings
can enable plugins and override plugin MCP options after trust is recorded.
Connections are reused for later chats in the same directory. After MCP
sign-in completes and the server reconnects, the chat can use its tools on
the next model step.

Interactive URL requests from MCP tools require a configured elicitation
hook. If no hook resolves the request, the tool returns an error and the
chat can continue.

## 2. Run the test CLI client

A lightweight CLI client is provided that communicates exclusively over gRPC.
It acts just like the main interactive CLI, rendering colors, streaming
tokens, and prompting you for tool permissions (y/n) via the gRPC
`action_required` event.

In a separate terminal, run:

```bash
npm run dev:grpc:cli
```

> **Note:** The gRPC definitions are located in `src/proto/openclaude.proto`.
> You can use this file to generate clients in Python, Go, Rust, or any other
> language.
