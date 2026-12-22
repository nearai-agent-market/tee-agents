# Verified inference service

`createNearInferenceService` from `index.ts` returns a Node HTTP `handler` and its `gateway`. The trusted supervisor supplies:

- An `InferencePolicy` with one exact canonical model, exact Gateway/model measured configurations, commit-pinned build provenance approvals, and finite limits. Missing approvals reject construction. Approval values must come from the trusted deployment-release process; the synthetic test policies are not deployment configuration.
- The NEAR API credential, available only to this service.
- Optionally, `githubProvenanceToken`, a separate trusted GitHub credential for the official SDK's provenance reads. It must contain 8–1024 printable ASCII characters without spaces or controls. Omission preserves unauthenticated public reads. The token stays in trusted callbacks, outside policy, agent configuration and request payloads; the SDK uses it only on its fixed GitHub API provenance endpoints, including approved Compose files and image attestations. It does not change approvals, verification, caching or retries. Provision it through private service configuration and never include it in logs or evidence.
- `authorize(IncomingMessage): Promise<OperationGuard>`, validating the local capability's tenant/thread/lease generation and current authorization. The HTTP handler passes no local Authorization, routing, session or tracing headers upstream.
- `recordEvidence(InferenceEvidence): Promise<void>`, durably recording only completion/model/policy identifiers, signer kind, byte count and usage before release. It must not log prompts or generated content.

The production constructor always uses `@nearai/inference-sdk/node` 0.5.0. It has no configurable upstream origin, custom successful verifier, weak-mode switch, provider fallback or model routing override. The internal `VerifiedChatGateway` factory seam is for integration tests; do not expose it through tenant configuration.

A deployment with `provenance.kind: 'compose-manager'` also requires this versioned configuration approval, alongside its exact `appCompose`, runtime measurements, `imagePolicies` and `composeManagerImagePolicy`:

```json
{
  "version": 1,
  "repository": "reviewed-owner/compose-files",
  "commit": "1111111111111111111111111111111111111111",
  "file": "prod/serving.yaml",
  "fileSha256": "2222222222222222222222222222222222222222222222222222222222222222",
  "services": ["reviewed-proxy", "reviewed-model"]
}
```

These are synthetic placeholders for `provenance.configuration`, not approved release values. The SDK authenticates the ordered Compose Manager action log before our deployment callback. The callback compares the **latest global `compose_up`** with the approved commit, file, file digest and exact nonempty service set; service order is immaterial. A newer deployment of another file cannot fall back to an older matching action. A subsequent `compose_down` or unknown operation rejects the scope. Later staging or a manager restart is allowed, and the SDK still verifies the latest manager image. Omitted/all-services selections are deliberately unsupported. An images-only approval cannot accept a measured Compose Manager deployment.

The action log does not report a repository identity. `repository` is the operator-approved source passed to the SDK, which fetches the exact commit/file and verifies its recorded digest before verifying required image provenance. The reviewer must check that the exact approved `appCompose` configures the intended source and launcher. Legacy `composeRepository` and `composeFile` aliases, when present, must equal the configuration values. Approvals with identical boot measurements may pin different reviewed dynamic scopes during a planned rotation; neither the action log nor the current deployment automatically creates an approval. [Pinned vendor verification guidance](https://github.com/nearai/inference-sdk/blob/8a3901011fe9c8e5161e80a8c197e43711818b8a/js/docs/verification-guide.md)

This verifies the recorded deployment action and configured required images. It does not enumerate every currently running container, authenticate environment-substituted configuration values, or establish GPU engine and model-weight provenance merely because their definitions appear elsewhere in the Compose file. In particular, a latest action selecting only proxy services leaves engine-image/weight coverage unresolved even when GPU hardware evidence passes. Production approval must account for the full intended serving trust scope; these checks never replace the existing hardware, TLS, build-provenance, E2EE or completion-receipt gates.

The only HTTP route is `POST /v1/chat/completions`. It accepts bounded text Chat messages and JSON function tools. It rejects remote media, unsupported request fields, routing/encryption headers, multiple completions and unbounded output-token requests. It supports nonstreaming JSON and buffered SSE. SSE requires consistent completion/model IDs, a `stop` or `tool_calls` finish reason, complete declared tool arguments, usage and `[DONE]`. Truncated, filtered and length-limited replies are not released. Usage must fit request output and policy total-token ceilings. No tokenizer-based input estimate is claimed: request-byte admission bounds the input and verified response usage supplies total-token accounting.

SSE may include cumulative usage with each delta. Every count must satisfy the token limits and exact total arithmetic, with unchanged prompt tokens and nondecreasing completion tokens. Final usage must accompany the terminal choice or a later empty-choice chunk; progress counts alone cannot complete a response. Repeated final counts must agree exactly. The parser preserves the original response bytes for the unchanged receipt verification and release checks.

Tool responses normally require `finish_reason: "tool_calls"`. An operator may explicitly set `responseCompatibility: { "allowStopForForcedToolCalls": true }` in a versioned policy for a provider that preserves `"stop"` for a forced named function. This behavior appears in [vLLM 0.34.0's finish-reason resolver](https://github.com/vllm-project/vllm/blob/v0.34.0/vllm/entrypoints/serve/utils/tool_calls_utils.py). Acceptance requires a named `tool_choice`, exactly one call matching that name, complete JSON-object arguments, a valid call ID and no nonempty refusal. Omitted, `auto`, `required` and `none` selections retain strict behavior, as do omitted/false compatibility settings. Truncated or filtered results remain rejected. The option is operator configuration, never a request field. It works for JSON and SSE without rewriting the response or skipping any verification: the original bytes are released only after the same provider receipt and final authorization checks. Source-level format compatibility is not evidence that a deployed model engine uses that source.

The service privately consumes the entire response, verifies the receipt with the same SDK instance, requires `provider_tee`, records evidence, rechecks `OperationGuard.assertActive()` and its signal, and synchronously hands the verified bytes to the sink. HTTP success headers are withheld until that point. Each request gets a separate client. `limits.maxConcurrentRequests` admits 1–50 requests; legacy policies that omit it remain serial, while the control executable requires it explicitly. Further requests wait in a finite FIFO queue with individual deadlines. The policy rejects concurrency × response-byte ceilings above 256 MiB. This bounds concurrent decrypted response payloads, not SDK allocations, queued inputs, copies or total RSS; deployment memory limits remain necessary. Receipt retries reuse the captured response and never create another inference request.

`gateway.close()` stops admission and signals cancellation. `gateway.whenRequestsSettled()` waits for calls visible through the SDK adapter; it is **not proof that every SDK-internal evidence request stopped**. An unresolved receipt call continues to occupy admission after the caller times out. The supervisor must use an isolated service process/container with an enforced memory ceiling and a termination deadline, and include it in checkpoint quiescence. SDK preflight/signature APIs do not expose full cancellation. The SDK also retains ciphertext internally; `responseBytes` bounds the bridge's decrypted stream, not total process RSS. Neither API can replace process isolation/resource enforcement.

The release sink must remain synchronous. Its caller owns delivery; it must not return success after scheduling a later unchecked side effect. The included HTTP sink copies the released bytes into the local response. Cancellation after bytes have been authorized and handed to the socket cannot retract bytes already delivered.

Run with Node >=24.22.1 and the repository lockfile:

```sh
node --test --test-timeout=30000 tests/inference/*.test.ts
npm run typecheck
```

Fixtures use synthetic verification results to test application sequencing only. They are not attestation proof. A real pinned OpenCode tool-call round trip through this service, actual Gateway/model policy compatibility, process memory/termination behavior, gateway-only network enforcement, account quotas and authorized live inference remain integration/release gates. The engineering evidence is in `docs/engineering/inference-contract.md` and `docs/engineering/runtime-probe.md`.
