# Deploy Lens with Helm

This chart installs the complete Lens API, UI and investigation runtime with ClickHouse and Keeper on one persistent volume. A LiteLLM gateway and PostgreSQL are not required

For optional help from your coding agent, use [Set it up for me](../../docs/setup-with-agent.md). Include that this deployment uses Helm; there are separate prompts for an existing gateway and external ClickHouse

Install the public Lens 0.15.0 chart. It pulls the release image by digest without a source checkout or build. Your cluster needs a default StorageClass, or set `clickhouse.storageClassName` explicitly. On EKS, install the [EBS CSI driver add-on](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html) and configure a StorageClass first

```sh
helm upgrade --install lens oci://ghcr.io/berriai/charts/lens \
  --version 0.15.0 --namespace lens --create-namespace --wait --timeout 10m
kubectl --namespace lens port-forward service/lens 4318:4318
```

Open `http://localhost:4318/ui/`. Obtain the generated private login credential locally with `kubectl --namespace lens get secret lens-admin -o jsonpath='{.data.admin-token}' | base64 --decode`. Keep this credential private. Helm reuses generated credentials on upgrades, and uninstall retains them and the ClickHouse volume

With bundled storage, the Lens pod stays in `Init` until ClickHouse answers. With your own ClickHouse, Lens restarts with `Error: Storage(Storage(Transport))` until it can connect. Persistent failures after that need the storage checks below. [Verify the signed release manifest](../../docs/releasing.md#verify-a-release) before adopting a release

The bundled ClickHouse deployment includes an ingress NetworkPolicy that permits TCP 8123 only from this release's Lens pods in the same namespace. Keeper and Raft ports are not exposed to other pods by that policy. Your cluster must use a CNI that enforces NetworkPolicy, and other policies selecting the ClickHouse pod must not grant broader access because Kubernetes combines their allowed traffic. External ClickHouse deployments need equivalent storage isolation managed by their operator

## Use existing ClickHouse

Skip this section when using the bundled database. Use [Managed ClickHouse](https://docs.litellm.ai/docs/proxy/lens/deployment/managed-clickhouse) for ClickHouse Cloud or [self-managed replicas](#self-managed-clickhouse-replicas) for a replicated cluster. For a single server, point every Lens instance at that server through a stable HTTP(S) endpoint

By default, Lens stores record payloads and indexes in local `ReplacingMergeTree` tables. Keeper coordinates publication of their current revisions; sharing Keeper across ClickHouse nodes does not replicate those payloads. This boundary applies to standalone Lens and Lens connected to a LiteLLM gateway

Create a Kubernetes Secret containing the authenticated ClickHouse URL and set `clickhouseSecret.name` and `clickhouseSecret.key`. This suppresses the bundled ClickHouse resources. The server must support KeeperMap and have Keeper configured, including `keeper_map_path_prefix`; the bundled [Keeper configuration](../../deploy/clickhouse/keeper.xml) is the single-server example. Use `clickhouseDatabase` for a database dedicated to Lens. The database credential must allow Lens to create its database, tables and materialized views, read and insert rows, and alter tables for publication and cleanup. A dedicated user with `ALL ON <lens_database>.*` was qualified against ClickHouse 26.9.6.6

ClickHouse Cloud needs no Keeper configuration. Lens 0.8.0 was qualified on a ClickHouse Cloud service running ClickHouse 26.6 with three replicas, where its tables use the Shared engines and KeeperMap is available. Cloud rejects `GRANT ALL ON <lens_database>.*`, so grant a dedicated user `CURRENT GRANTS ON <lens_database>.*` instead

Startup initializes the schema and writes initial application state before opening the HTTP listener. Missing Keeper configuration or insufficient database permissions causes startup to fail. Check `kubectl --namespace lens logs deployment/lens` and the ClickHouse server logs, correct the configuration or grants, then repeat the installation check. For a single server, make sure the endpoint always reaches that server

The external-storage qualification on ClickHouse 26.9.6.6 observed these startup failures:

| Lens startup diagnostic | Configuration to check |
| --- | --- |
| `StateStorage(StateFailed { status: 400, code: Some(36) })` with an unconfigured KeeperMap server | Configure Keeper, the ClickHouse `zookeeper` connection and `keeper_map_path_prefix`, following the linked single-server example. Code 36 can also describe other invalid arguments, so use the ClickHouse logs to confirm the cause |
| `Storage(Storage(SchemaFailed(403)))` with a SELECT-only database user | Have the database administrator grant the Lens user the database creation, schema and write permissions listed above. Use a database dedicated to Lens |

Payloads and Keeper metadata must be backed up and restored together. An external database is never deleted by this chart. Existing installations need the documented writer handoff and data migration before changing their runtime, not just a Helm image update

## Self-managed ClickHouse replicas

Use a Lens build with replica support on every writer. This mode supports one shard with two or more fixed replicas. Keep the existing settings for ClickHouse Cloud and single servers. The bundled chart still deploys one server

Configure the same Keeper service, KeeperMap prefix, and shard macro on each ClickHouse server, with a unique replica macro per server. Use a dedicated database name and a fresh Keeper path. Run this on each server before starting Lens

```sql
CREATE DATABASE lens ENGINE = Replicated('/clickhouse/databases/lens', '01', '{replica}')
```

Set `CLICKHOUSE_DATABASE=lens` and add `lens_replicas=2` to the authenticated `CLICKHOUSE_URL` in the external storage secret, for example `https://clickhouse.example.org:8443/?lens_replicas=2`. Use the actual number of replicas. Give Lens access to the database and read access to `system.databases`, `system.clusters`, and `system.tables`. Point each Lens instance at a fixed replica. If using a balanced endpoint, configure replicated access control for users, grants, and row policies across all backends before enabling scoped SQL readers

Lens checks the database engine, shard count, replica count, and existing tables at startup. It creates replicated tables and waits for every replica to acknowledge inserts before publishing revisions through KeeperMap. If a replica is down, writes can fail until it returns. Keep membership fixed while Lens runs. This mode does not support multiple shards, automatic failover during an outage, or in-place conversion of local tables

Verify both replicas with `SELECT name, engine FROM system.tables WHERE database = 'lens'`. The storage tables should use ReplicatedMergeTree engines and the revision table should use KeeperMap. Create a dataset and ingest a trace through one Lens instance, then read both through the other. A new ingestion key can return HTTP 429 on another Lens instance until its next 30-second credential refresh

## When ClickHouse is low on memory

Lens samples ClickHouse every 30 seconds. At 80% of the database's current memory limit, administrators see a warning in Lens and the service emits a warning to its logs. ClickHouse can lower its limit while it runs, even when the pod limit stays the same. The warning clears below 70%. A spike between samples can still cause a read to fail before the warning appears

To notify on-call while Lens is closed, route the structured log field `fields.event=lens_storage_memory_pressure` through your existing log alerting. Lens repeats the event every five minutes while pressure persists. Alert separately on `lens_storage_capacity_unavailable` if the monitor loses access and `lens_storage_memory_limited` if ClickHouse rejects the check. The monitoring query needs read access to ClickHouse system metrics and server settings

The pressure event includes the current limit, tracked allocations, resident memory and memory used by background merges. It also records the dynamic-limit setting, the reported cgroup limit and available host RAM. The accompanying `lens_storage_active_queries` event records memory for queries visible to the database account and the normalized hash of the largest one. Use that hash in `system.query_log` to investigate an expensive query. The snapshots can miss a short query that already finished

To investigate a past rejection, use a read-only ClickHouse account with access to `system.metric_log`, `system.query_log` and `system.part_log`. From the Lens repository, run the [memory diagnostic](../../docs/diagnose-clickhouse-memory.sql) against the affected server with the UTC timestamp from the error. The bundled chart sets a one-day TTL on these logs, so collect them promptly

```sh
clickhouse-client --param_incident='2026-01-15 12:00:00' --queries-file docs/diagnose-clickhouse-memory.sql
```

The first result compares tracked memory with memory used by merges and mutations around the error. The next two rank queries and merges that overlapped the error and finished within the following hour. Each peak belongs to its own operation and may have occurred at a different time. Empty results can also mean the logs were disabled or expired

If memory stays high under normal traffic, increase the memory reserved for ClickHouse. For the bundled database, raise `clickhouse.resources.requests.memory` in your Helm values, ensure a node in the volume's zone can fit that request, and raise `clickhouse.resources.limits.memory` if it caps the desired budget. For external ClickHouse, resize it with your database provider. Verify that ClickHouse reports the larger budget and that Lens can open a real trace under normal load

```sql
SELECT formatReadableSize(toUInt64(getServerSetting('max_server_memory_usage'))) AS current_budget
```

## Connect a gateway

Set `gateway.enabled=true` and configure two separate values shared with the gateway. The service token authenticates internal data requests; the signing secret authenticates delegated user identities. The Lens admin login credential remains separate

Reference the two keys from your secret manager:

```yaml
gateway:
  enabled: true
  secretName: lens-connection
  secretKey: gateway-secret
serviceTokenSecret:
  name: lens-connection
  key: service-token
```

Create `lens-connection` through your secret manager. Generate each value independently with `openssl rand -hex 32`. Its `gateway-secret` value must match the gateway's `LENS_GATEWAY_SECRET`; its `service-token` value must match `LITELLM_LENS_SERVICE_TOKEN`. Both values must contain at least 32 characters. If the services use different namespaces, create the Secret with identical values in both namespaces

With `gateway.enabled`, the standalone sign-in page offers Log in with LiteLLM once Lens knows the gateway's browser address: set `LENS_GATEWAY_PUBLIC_URL` through `extraEnv` (it falls back to `LENS_GATEWAY_URL`, then `LENS_GATEWAY_API_BASE`), and make the gateway's `lens.publicUrl` the Lens browser origin, since the gateway sends the browser back there after sign-in

`publicUrl` is the Lens browser origin, and Lens rejects sign-in and saves from any other origin. Left empty, it is the `ingress.host` address when `ingress` is enabled (`https` when `ingress.tls` is set, otherwise `http`) and `http://localhost:4318` without ingress. Set it when browsers use a different scheme or port, for example TLS terminated at a load balancer. The install fails when `publicUrl` names a different host than `ingress.host`. `ingestionUrl` is the URL agents can reach and defaults to `publicUrl`. Enable `ingress` for an externally routed standalone UI and API, or set `service.type` to `NodePort` or `LoadBalancer` (with `service.nodePort` for a fixed port) and set `publicUrl` to the address browsers open. Supply analysis provider configuration through `extraEnv` or `extraEnvFrom`, using Secret references for credentials

The gateway chart at `oci://ghcr.io/berriai/litellm/chart/litellm` does not deploy Lens or PostgreSQL. For chart version `1.111.0-rc.2`, set `lens.enabled: true`, `lens.url`, `lens.publicUrl`, `lens.gatewaySecret.name` and `lens.serviceTokenSecret.name`. The Secret keys default to `gateway-secret` and `service-token`. Removed `lensWorker.*` values are not supported and enabling them fails the render

For Lens in namespace `lens`, the gateway's `lens.url` can be `http://lens.lens.svc.cluster.local:4318`. With port-forward only, use `http://localhost:4318` for Lens `publicUrl` and gateway `lens.publicUrl`. This address works only for browsers and agents on the computer with the open tunnel. Use reachable HTTPS addresses for team access. The [complete Kubernetes example](https://docs.litellm.ai/docs/proxy/lens/deployment/kubernetes#existing-deployment) includes both namespaces, gateway database and master key setup

## Render with GitOps

Helm installations generate credentials once and reuse them through a live cluster lookup. Argo CD and other offline renderers cannot perform that lookup. For those deployments, provision secrets through your existing secret manager and set `adminTokenSecret.name`, `gateway.secretName` and `serviceTokenSecret.name` before rendering. The gateway references are needed only when `gateway.enabled=true`

The bundled database also generates a password. Use `clickhouseSecret.name` with your existing supported ClickHouse deployment for deterministic GitOps rendering. These settings belong to the separate Lens release, not the gateway chart. Verify two consecutive renders produce identical Secret references before syncing; do not commit rendered secret values to Git

## Select versions independently

`image.digest=sha256:<64 lowercase hex characters>` takes precedence over `image.tag`. Select Lens and gateway versions independently when their API contracts are compatible. Changing the Lens image leaves gateway pod templates unchanged, and changing the gateway image leaves the Lens pod template unchanged

Use one release owner per resource. Moving a bundled deployment into a separate Helm release or Argo application requires retaining its storage and credentials, stopping old writers, transferring ownership, and then starting the new runtime. Do not enable two controllers for the same deployment

For a Helm ownership transfer from a legacy gateway chart that bundled Lens, first use that old chart's `lensWorker.retainResources=true` and stop its Lens writers. Move that old release to external mode so its saved manifest no longer owns Lens resources, while Helm retains them. Do this before adopting the current gateway chart, which rejects `lensWorker.*`. Install the independent Lens release with `--take-ownership`, copying `fullnameOverride`, `nameOverride`, `component` and `clickhouse.nameOverride` from the existing resources. Set `instanceOverride` to the old release name to preserve immutable deployment and storage selectors. Reuse the existing secrets, restore the replica count and verify data before retiring the old ownership. The new release defaults `retainResources=false`, so later uninstalls follow normal Helm behavior while preserving credentials and PVCs

## Check the chart

```sh
helm lint helm/lens
helm unittest -f 'tests/*_tests.yaml' helm/lens
helm package helm/lens
```

The unit suites check standalone startup configuration, credential reuse, persistent storage, external storage, digest selection and gateway connection settings. Actual installation, upgrades and recovery need a Kubernetes rehearsal with the selected release image
