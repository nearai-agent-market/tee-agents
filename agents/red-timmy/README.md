# Red Timmy domain package

This package contains review instructions, domain rules, and the unchanged `red-review/verdict@1` schema. The platform provides OpenCode 2.6.7, the approved confidential model profile, a read-only source snapshot, local tools, assignment-scoped Market MCP, durable state, and execution evidence.

`agent.yaml` explicitly includes every packaged file. There are no runtime dependencies or executable installation hooks. `modelProfile: confidential-review` is a required deployment-policy name; it is not a configured model or an assurance that inference policy exists.

This is the `red-timmy/read-only-review@1` migration. It preserves finding IDs, severity/confidence values, counts, candidate disposition, safe/not-covered lists, and the report-based follow-up categories. Target-controlled container builds, runnable attack material, legacy evidence sealing, and the former runtime/controller are outside this package. The platform must supply and validate its own evidence contract before readiness can be claimed.
