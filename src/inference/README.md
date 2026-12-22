# Verified inference service

`createNearInferenceService` from `index.ts` returns a Node HTTP `handler` and its `gateway`. The trusted supervisor supplies:

- An `InferencePolicy` with one exact canonical model, exact Gateway/model measured configurations, commit-pinned build provenance approvals, and finite limits. Missing approvals reject construction. Approval values must come from the trusted deployment-release process; the synthetic test policies are not deployment configuration.
- The NEAR API credential, available only to this service.
- `authorize(IncomingMessage): Promise<OperationGuard>`, validating the local capability's tenant/thread/lease generation and current authorization. The HTTP handler passes no local Authorization, routing, session or tracing headers upstream.
- `recordEvidence(InferenceEvidence): Promise<void>`, durably recording only completion/model/policy identifiers, signer kind, byte count and usage before release. It must not log prompts or generated content.

The production constructor always uses `@nearai/inference-sdk/node` 0.5.0. It has no configurable upstream origin, custom successful verifier, weak-mode switch, provider fallback or model routing override. The internal `VerifiedChatGateway` factory seam is for integration tests; do not expose it through tenant configuration.

The only HTTP route is `POST /v1/chat/completions`. It accepts bounded text Chat messages and JSON function tools. It rejects remote media, unsupported request fields, routing/encryption headers, multiple completions and unbounded output-token requests. It supports nonstreaming JSON and buffered SSE. SSE requires consistent completion/model IDs, a `stop` or `tool_calls` finish reason, complete declared tool arguments, usage and `[DONE]`. Truncated, filtered and length-limited replies are not released. Usage must fit request output and policy total-token ceilings. No tokenizer-based input estimate is claimed: request-byte admission bounds the input and verified response usage supplies total-token accounting.

The service privately consumes the entire response, verifies the receipt with the same SDK instance, requires `provider_tee`, records evidence, rechecks `OperationGuard.assertActive()` and its signal, and synchronously hands the verified bytes to the sink. HTTP success headers are withheld until that point. Each request gets a separate client. `limits.maxConcurrentRequests` admits 1–50 requests; legacy policies that omit it remain serial, while the control executable requires it explicitly. Further requests wait in a finite FIFO queue with individual deadlines. The policy rejects concurrency × response-byte ceilings above 256 MiB. This bounds concurrent decrypted response payloads, not SDK allocations, queued inputs, copies or total RSS; deployment memory limits remain necessary. Receipt retries reuse the captured response and never create another inference request.

`gateway.close()` stops admission and signals cancellation. `gateway.whenRequestsSettled()` waits for calls visible through the SDK adapter; it is **not proof that every SDK-internal evidence request stopped**. An unresolved receipt call continues to occupy admission after the caller times out. The supervisor must use an isolated service process/container with an enforced memory ceiling and a termination deadline, and include it in checkpoint quiescence. SDK preflight/signature APIs do not expose full cancellation. The SDK also retains ciphertext internally; `responseBytes` bounds the bridge's decrypted stream, not total process RSS. Neither API can replace process isolation/resource enforcement.

The release sink must remain synchronous. Its caller owns delivery; it must not return success after scheduling a later unchecked side effect. The included HTTP sink copies the released bytes into the local response. Cancellation after bytes have been authorized and handed to the socket cannot retract bytes already delivered.

Run with Node >=24.22.1 and the repository lockfile:

```sh
node --test --test-timeout=30000 tests/inference/*.test.ts
npm run typecheck
```

Fixtures use synthetic verification results to test application sequencing only. They are not attestation proof. A real pinned OpenCode tool-call round trip through this service, actual Gateway/model policy compatibility, process memory/termination behavior, gateway-only network enforcement, account quotas and authorized live inference remain integration/release gates. The engineering evidence is in `docs/engineering/inference-contract.md` and `docs/engineering/runtime-probe.md`.
