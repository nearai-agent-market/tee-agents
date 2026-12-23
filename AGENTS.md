# Project instructions

## Testing

Use Node 24.22.1 and the built-in `node:test` runner. Run `npm run typecheck`, `npm test`, and `npm run build`. Read `TESTING.md` before runtime/browser/live checks. Install pinned check tools using `bash scripts/install-check-tools.sh`; do not count skipped backup tests as coverage.

## Implementation boundaries

- Treat agents, source packages, repository content and model responses as untrusted inputs.
- Preserve tenant/thread/lease checks immediately before output and effects. Never recycle an assigned worker.
- Do not destroy a worker after failed checkpoint persistence, replay uncertain turns, or retry unknown Market mutations.
- Use established crypto and vendor verification libraries. Keep account credentials in trusted gateways and out of agent packages, logs, test evidence and command arguments.
- Local mocks and generated verifier fixtures must never be reported as live TEE or 50-session readiness.
- Keep `.research`, `.state`, `.tools`, private notes and environment files out of commits. Run `python3 scripts/scan-publication.py` before publication.
- Do not weaken GitHub organization rules to publish. Keep production readiness gaps explicit in documentation.
