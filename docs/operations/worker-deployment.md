# Worker deployment

`renderWorkerCompose()` in `src/services/deployment.ts` produces the fixed Compose topology for `worker-env.ts`. Supply a published supervisor repository pinned by its final image digest. The verifier defaults to the reviewed dstack-verifier 0.6.7 digest already used by this repository. A different verifier must be explicitly supplied and reviewed.

```js
import { renderWorkerCompose } from './src/services/deployment.ts';

const deployment = renderWorkerCompose({
  supervisorImage: 'REGISTRY/REPOSITORY@sha256:REVIEWED_DIGEST',
});
process.stdout.write(deployment.dockerCompose);
```

The placeholders above intentionally fail validation. The renderer accepts image references only; it has no field for account keys, tenant credentials, source, model prompts, bootstrap values, or arbitrary Compose overrides. Validate the output with `docker compose -f worker.compose.yaml config --quiet` before provisioning.

The trusted supervisor starts as root on the CVM's host network so the measured entrypoint can configure the dedicated runtime bridge and its firewall. Its capabilities are limited to network initialization, directory ownership, and dropping to UID1000. It has read-only root storage, temporary scratch directories, and the dstack and Docker sockets. A read-only Docker socket mount still grants Docker API authority; only the trusted supervisor receives it. Agent runtimes are separate sibling containers created by `GuestWorkerFactory`, with their own restricted mounts and no account credentials or supervisor sockets.

This deployment fixes the public worker listener to `WORKER_PUBLIC_PORT = 8443`; sealed configuration and discovery must use that port. The measured app manifest restricts gateway forwarding to `8443` with `pp: false`, so the listener receives TLS directly. Port `8090` is omitted, and provisioning sends `guest_agent_gateway_access: 'closed'` as explicit confirmation. That confirmation closes guest-agent forwarding for everyone, including Phala Cloud; it does not merely restrict public access. Worker attestation and health remain available through the worker's own TLS endpoint. [Phala gateway port policy](https://docs.phala.com/phala-cloud/networking/gateway-port-policy)

Phala's `public_urls` list does not enumerate every host-network listener. Discovery constructs the documented `https://<instance_id>-8443s.<gateway>` candidate from the exact management worker's stable instance identity, a reviewed gateway domain and the approved port. It rejects contradictory advertised same-port routes, malformed metadata, an explicitly denying ingress policy and identity changes during lookup. Discovery grants no readiness or payload access: normal CA/hostname validation, fresh full attestation and peer-key checks still follow. [TLS passthrough routing](https://docs.phala.com/phala-cloud/networking/tls-passthrough), [exact-instance gateway lookup](https://github.com/Dstack-TEE/dstack/blob/v0.6.7/dstack/gateway/src/main_service.rs#L2609), [network metadata](https://docs.phala.com/api-reference/cvms/get-cvm-network-info)

`/dstack/persistent/tee-agents-worker` is a host bind mount at that same absolute path inside the supervisor. dstack 0.6.7 mounts its encrypted persistent data disk at `/var/volatile/dstack/persistent` and bind-mounts the parent work directory at `/dstack`. Arbitrary `/var/lib` directories are not on that persistent disk: dstack separately mounts only its selected container runtime directories there. [Pinned guest boot script](https://github.com/Dstack-TEE/dstack/blob/v0.6.7/os/common/rootfs/dstack-prepare.sh)

Identical host and supervisor paths are required because the host Docker daemon resolves sibling runtime bind mounts in the host filesystem. Replacing this with an anonymous volume or a differently named host path would break workspace and checkpoint isolation. The persistent disk preserves state across reboots of the same CVM; independent committed checkpoint backups remain required before destroying a worker or restoring on a fresh CVM.

The verifier has its own bridge network and download cache, no supervisor sockets, and no environment secrets. Only `127.0.0.1:8080` is published on the host. Worker upstream configuration must use `http://127.0.0.1:8080` as its verifier origin. The dedicated runtime bridge firewall allows host access only to the scoped relay on `172.30.0.1:4301`; it denies verifier and other host access and denies forwarding. The verifier needs outbound access for vendor collateral and OS-image verification. The pinned image's configuration listens on container port 8080 and stores its cache at `/tmp/dstack-verifier/cache`. Compose validation alone does not establish that the firewall works on a deployed CVM.

Only `TEE_BOOTSTRAP_ID` and `TEE_WORKER_BOOTSTRAP` are passed through to the supervisor. Compose uses environment key names without `${...}` interpolation or embedded values. The same two keys must be declared in `PhalaTemplate.environmentKeys` before provisioning. Initial boot without these sealed values starts neither a listener nor an agent. The controller performs one encrypted-environment update after obtaining the management VM UUID, and then confirms the exact bootstrap nonce and a digest of the actual received environment bytes over the attested worker TLS channel. Unknown update outcomes are reconciled without repeating the mutation. Both services disable container logging.

The bootstrap verifier defaults to timestamp-protected KMS evidence. Phala Cloud's current app-key endpoint also has an explicitly supported `legacy-pinned-root` mode: the established vendor verifier checks the app/public-key signature against an operator-pinned KMS signer. That mode proves the app/key binding; it makes no timestamp or app-epoch freshness claim and is never selected automatically. Account credentials stay in the control service. [Vendor signature verification](https://github.com/Dstack-TEE/dstack/blob/next/sdk/js/src/verify-env-encrypt-public-key.ts)

## Approving the measured app manifest

The Docker Compose text is only one part of dstack's measured app manifest. `approveWorkerManifest()` accepts the **complete reviewed manifest** and checks that its Compose text, environment allowlist, KMS selection, instance identity, and private metadata flags match the renderer. It then uses the pinned official `preprocessAppCompose()` and `getComposeHash()` implementations. For dstack 0.6.x, the vendor normalizer emits manifest version `"3"`, represents init scripts as a list, and applies the documented optional-field and gateway normalization. [Vendor normalization and hashing source](https://github.com/Phala-Network/phala-cloud/blob/3d8010546c2b00c25df53b36e8f0ddf93c64a0b6/js/src/utils/get_compose_hash.ts)

Do not treat a hash of a hand-written subset as the backend's approved compose hash. Review the backend's complete resulting manifest, including any `name`, `features`, `pre_launch_script`, `init_script`, `key_provider`, `key_provider_id`, `secure_time`, storage, requirements, and port-policy fields it emits. The renderer deliberately does not guess defaults, fetch scripts, or silently incorporate a server-selected release. If a backend-generated name or script varies between workers, resolve that difference in the measured provisioning contract before approving a reusable warm-pool release.

For constructing that complete candidate, Phala publishes [backend-generated app-compose test vectors](https://github.com/Phala-Network/phala-cloud/blob/3d8010546c2b00c25df53b36e8f0ddf93c64a0b6/test-vectors/app_compose_hash.json) and an official [renderer with explicit backend defaults](https://github.com/Phala-Network/confidential-models/blob/ac9142eece5342f7a0ea79ef19a47ada7aef9917/tools/render.py). These establish serialization and model defaults, including `features`, storage and time flags; they do not prove which scripts the create endpoint selects for a particular workspace. Supply a stable measured `name` independently of the per-worker management name and all reviewed fields through the SDK's normal `compose_file` object. The prepared hash must match this candidate before any paid commit; reject an unexpected backend addition instead of silently adopting it. The advanced `compose_file_raw` option is unnecessary for this path and can require a separate workspace feature.

`createWorkerManifest({ supervisorImage, osImage: 'dstack-0.6.7' })` constructs that explicit candidate with the fixed measured name `tee-agents-worker-v1`, ZFS storage, the published default time flag, no added scripts, the restrictive 8443-only gateway policy, and this renderer's private flags and bootstrap allowlist. It returns `manifest`, `serializedManifest` and `composeHash`. Set the provider template's `appCompose` to that manifest and `approvedComposeHash` to its reviewed hash. The provider verifies the hash locally before I/O, clones the manifest for each prepare request, and keeps the separate per-worker management name outside it. The SDK's gateway alias normalization preserves the same measured hash. A backend-added script or other measured difference still prevents commit; this constructor does not approve backend output automatically.

```js
import { approveWorkerManifest } from './src/services/deployment.ts';

const approval = approveWorkerManifest({
  supervisorImage: reviewedSupervisorImage,
  osImage: 'dstack-0.6.7',
  manifest: completeReviewedBackendManifest,
});
// Review approval.serializedManifest and record approval.composeHash in the release.
```

Provisioning must compare the server's prepared compose and OS hashes with that approved release before commit. The resulting worker still needs live TLS, attestation, browser/tool health, and exact-instance checks before entering the warm pool. Renderer tests use no cloud and make no TEE or 50-session readiness claim.
