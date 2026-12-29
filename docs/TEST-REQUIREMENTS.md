# Test requirement index

Tests carry the IDs below in their `it()` names; one test may cover more than one ID. These IDs provide a stable link from an assertion to its canonical behavior source. When a test or contract changes, update this index; do not reuse an ID for a different behavior. IDs whose source is marked as an internal invariant classify helper-level tests, not user-facing contract coverage.

| ID | Requirement | Canonical source |
| --- | --- | --- |
| ISHIGAMI-FACTORY-ACCEPTANCE-01 | One fixture-pinned README task crosses local Queue admission, durable receipt, signed managed assignment, Senku advisory, claim-bound validation evidence, publication intent, lost-reply replay, and cancellation using the real Soyuz Worker with local D1 and fake providers. | [Offline Ishigami factory acceptance](ISHIGAMI-FACTORY-ACCEPTANCE.md) |
| `PUBLICATION-DISPATCH-01` | The scheduled Worker sends the original authorized request to Kirisame, retries with the same identity and content after a lost acknowledgement, and skips cancelled or expired intents. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `PUBLICATION-RESTART-01` | A pending, authorized Testacoda-shaped publication survives a Soyuz Worker reload in disposable D1/R2, keeps its publication identity and fingerprint, dispatches once to a recording fake, and leaves expired or cancelled work undispatched. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `AUTH-MINIMUM-01` | Configured API tokens have a 16-character minimum. | [Deployment token configuration](DEPLOYMENT.md#api-token-configuration) |
| `AUTH-REST-01` | Client and worker routes use separate credentials. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `AUTH-ROTATE-GRACE-01` | Previous client and worker credentials are accepted only until their configured expiry. | [Deployment: API token configuration](DEPLOYMENT.md#api-token-configuration) |
| `CONTRACT-VERSION-01` | Soyuz/Kaseki messages use contract version 1. | [Transport contract: overview](CONTRACT.md) |
| `KASEKI-HANDOFF-01` | A Kaseki host can consume the published contract-v1 envelope, persist claim intent, claim the canonical run, and start with the current claim fencing ID. | [Transport contract: Queue message and worker callbacks](CONTRACT.md#queue-message); [Kaseki handoff](KASEKI-INTEGRATION.md#handoff-and-authorization) |
| `KASEKI-RECOVERY-01` | Uncertain claim responses and duplicate delivery after host restart reuse the same run and callback IDs without duplicate lifecycle events. | [Transport contract: Queue message and worker callbacks](CONTRACT.md#queue-message); [Kaseki handoff](KASEKI-INTEGRATION.md#handoff-and-authorization) |
| `KASEKI-START-AUTH-RECOVERY-01` | If `/started` commits before the host durably authorizes local execution, the Queue lease is retried and the same callback is replayed before the lease is acknowledged. | [Kaseki handoff](KASEKI-INTEGRATION.md#handoff-and-authorization) |
| `KASEKI-ACK-RECOVERY-01` | A lost Queue acknowledgement response permits redelivery, while the durable run mapping prevents a second local job or duplicate start callback. | [Kaseki handoff](KASEKI-INTEGRATION.md#handoff-and-authorization) |
| `KASEKI-CANCEL-POLL-01` | A Kaseki host observes canonical cancellation state and confirms cancellation after cleanup. | [Transport contract: cancellation](CONTRACT.md#public-endpoints); [Kaseki cancellation behavior](KASEKI-INTEGRATION.md#callback-and-cancellation-behavior) |
| `AUTH-CONFIG-01` | Missing server-side API keys return 503. | [Transport contract: errors](CONTRACT.md#errors) |
| `AUTH-ROTATE-01` | Rotated or revoked credentials are rejected; static tokens do not expire automatically. | [Transport contract: errors](CONTRACT.md#errors) |
| `ARTIFACTS-01` | A running worker can upload an owned artifact and clients need authentication to list or download it. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks); [public endpoints](CONTRACT.md#public-endpoints) |
| `ARTIFACTS-02` | Artifact uploads are rejected after a run becomes terminal. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `ARTIFACTS-03` | Artifact request bodies must match their declared byte length. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `ARTIFACTS-04` | Expired artifacts are removed from R2 and D1. | [Deployment: worker configuration](DEPLOYMENT.md#worker-configuration) |
| `ARTIFACTS-05` | Failed R2 deletion leaves artifact metadata available for a later cleanup retry. | [Deployment: worker configuration](DEPLOYMENT.md#worker-configuration) |
| `ARTIFACTS-06` | The per-run artifact cap includes pending uploads and is enforced atomically. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `ARTIFACTS-07` | Uploads require the current worker and claim fencing identity. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `ARTIFACTS-08` | An R2 cleanup failure remains indexed for the retention sweep. | [Deployment: worker configuration](DEPLOYMENT.md#worker-configuration) |
| `ARTIFACTS-09` | Unsupported artifact kinds are rejected before run state is read. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `ARTIFACTS-10` | Artifact ownership is rechecked if a run completes during upload reservation. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `PERSISTENCE-90D-01` | Runs and run-associated records expire at canonical creation plus 90 days, and retention pins cannot extend the deadline. | [Persistence and retention](PHASE-ABC-PERSISTENCE-RETENTION.md#retention-policy) |
| `PERSISTENCE-RECON-01` | Bounded D1/R2 reconciliation queues old orphan objects and marks indexed artifacts whose R2 object is missing. | [Persistence and retention](PHASE-ABC-PERSISTENCE-RETENTION.md#retention-policy) |
| `PERSISTENCE-RECON-02` | Cleanup is bounded, retries queued R2 deletes, and reports cleanup failures. | [Persistence and retention](PHASE-ABC-PERSISTENCE-RETENTION.md#cleanup-and-reconciliation) |
| `PERSISTENCE-CONTRACT-01` | Persistence record schemas and examples are versioned and separate from API, migration, and engine versions. | [Persistence contracts](PHASE-ABC-PERSISTENCE-RETENTION.md#versioning) |
| `ARTIFACTS-IDEMPOTENCY-01` | Replaying an artifact ID with identical bytes is safe; different bytes conflict. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `DEPLOY-MIGRATION-HISTORY-01` | Deployment is blocked when migrations are missing, unexpected, or out of order. | [Deployment: GitHub Actions deployment](DEPLOYMENT.md#github-actions-deployment) |
| `OAUTH-05` | The protected dashboard identity endpoint returns the allowlisted user's GitHub login and enforces the existing OAuth access policy. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints) |
| `OAUTH-06` | RFC 7009 revocation invalidates the dashboard's OAuth access token. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints) |
| `OAUTH-07` | Dashboard run-list summaries include operational health and last-heartbeat fields. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `OAUTH-08` | The authenticated dashboard receives sanitized retained outcome aggregates without prompt data. | [Dashboard endpoints](CONTRACT.md#public-endpoints); [Kaseki callback and outcome behavior](KASEKI-INTEGRATION.md#callback-and-cancellation-behavior) |
| `OAUTH-01` | Dashboard data is available only to an allowlisted GitHub user. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints); [deployment: OAuth configuration](DEPLOYMENT.md#one-time-cloudflare-bootstrap) |
| `OAUTH-02` | Dashboard endpoints are read-only except the allowlisted JEV decision and feedback POSTs, which require an authenticated `soyuz:read` token; OAuth tokens do not authenticate agent HTTP operations. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints); [UTCP authentication](UTCP.md#authentication); [run operations](RUN-OPERATIONS.md) |
| `OAUTH-ORIGIN-01` | The configured public OAuth origin is accepted only as a canonical HTTPS origin without a path or embedded credentials. | [Deployment: OAuth configuration](DEPLOYMENT.md) |
| `OAUTH-03` | Consent content is escaped, non-cacheable, non-framable, and approval is bound to the same-origin browser request. | [Deployment: OAuth consent security](DEPLOYMENT.md#oauth-consent-security) |
| `OAUTH-04` | Dashboard run details and event pages expose sanitized data to the allowlisted user. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints) |
| `A2UI-PROTOCOL-01` | The official A2UI v1.0 core processor and Soyuz boundary reject unsupported catalogs, components, actions, bindings, data writes, malformed topology, and oversized messages. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `A2UI-ACTION-01` | Template actions are limited to host-owned run selection, refresh, and filter reset behavior. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `A2UI-RENDER-01` | The native renderer resolves host-owned bindings, expands bounded lists, and renders run values as text nodes. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `A2UI-RENDER-02` | Event history is collapsed by default and status filtering and sorting use fixed labelled host controls. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `RUN-OPERATIONS-TEMPLATE-01` | The dashboard binds the fixed, validated A2UI run-operations template to bounded host-loaded data without runtime generation. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `RUN-OPERATIONS-PRIVACY-01` | A2UI bindings omit repository internals, raw provider errors, and private publication fields. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `JEV-ADAPTER-01` | The Senku client sends the approved profile ID, schema version, exact server-built input, and machine token through the Service Binding. | [Senku integration](SENKU-INTEGRATION.md#profile-mapping-and-evidence-boundary) |
| `JEV-ADAPTER-02` | The Senku client rejects malformed or oversized responses, invalid answer shapes, wrong profile metadata, and remote errors without exposing response bodies. | [Senku integration](SENKU-INTEGRATION.md#timeout-and-error-mapping) |
| `JEV-ADAPTER-06` | The Senku client accepts explicit null confidence values and validates supported NouL, choice, and score answers. | [Senku integration](SENKU-INTEGRATION.md#profile-mapping-and-evidence-boundary) |
| `JEV-CROSS-WORKER-01` | A local Wrangler harness connects the Soyuz Worker to Senku through the configured Service Binding, authenticates with the Soyuz machine token, makes one mocked provider call, returns the compatible dashboard response, and leaves run state unchanged. | [Senku integration](SENKU-INTEGRATION.md#dashboard-compatibility-and-feedback) |
| `JEV-CROSS-WORKER-FAULTS-01` | The two-Worker harness maps synthetic OpenRouter 503, malformed JSON, and abortable timeout failures to safe Soyuz errors without retrying, leaking upstream bodies, or changing run state. | [Senku integration](SENKU-INTEGRATION.md#dashboard-compatibility-and-feedback); [resilience plan](RESILIENCE-PLAN.md) |
| `JEV-API-01` | JEV decisions require allowlisted read scope and use only the server-built Senku profile input. | [Senku integration](SENKU-INTEGRATION.md#profile-mapping-and-evidence-boundary) |
| `JEV-KASEKI-01` | Kaseki output review sends only a bounded summary and canonical run outcome fields; it treats the summary as untrusted data. | [Senku integration](SENKU-INTEGRATION.md#profile-mapping-and-evidence-boundary) |
| `JEV-FEEDBACK-01` | Per-user ratings can be updated for a retained run/profile and persist no JEV answer or input. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `JEV-METRICS-01` | Decision logs contain profile, model, elapsed time, and outcome only; provider content and run IDs are excluded. | [Senku integration](SENKU-INTEGRATION.md#timeout-and-error-mapping) |
| `JEV-A2UI-01` | A2UI actions cannot invoke JEV or fabricate JEV component data. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `JEV-A2UI-02` | The reusable run-card JEV panel sends one explicit, fixed-profile request and displays validated results as advisory information. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `JEV-SELECT-01` | Completed runs with an outcome summary suggest Kaseki output/outcome review; failed, admission-failed, or suspect-stalled runs suggest operational triage; healthy/in-progress runs do not auto-suggest a JEV call. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `JEV-RENDER-01` | JEV probabilities, score ranges, and confidence render as bounded accessible text and native progress controls. | [run operations](RUN-OPERATIONS.md#a2ui-and-renderer-boundary) |
| `OAUTH-CALLBACK-01` | GitHub authorization completes only after consent and redirects an authorization code to the registered client without exposing the GitHub token. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints); [deployment: OAuth configuration](DEPLOYMENT.md#one-time-cloudflare-bootstrap) |
| `HEALTH-DB-01` | Health and run history report D1 unavailability safely. | [Transport contract: public endpoints and errors](CONTRACT.md#public-endpoints) |
| `HEALTH-SCHEMA-01` | Health reports unavailable when the current Worker requires D1 columns that are missing from the deployed schema. | [Deployment: Worker configuration and health check](DEPLOYMENT.md#worker-configuration) |
| `DASHBOARD-SECURITY-01` | Dashboard assets receive the configured browser security headers. | [Deployment: Worker configuration](DEPLOYMENT.md#worker-configuration) |
| `DASHBOARD-CACHE-01` | Stable dashboard assets use a short browser cache lifetime. | [Deployment: Worker configuration](DEPLOYMENT.md#worker-configuration) |
| `DASHBOARD-CACHE-02` | Partial dashboard asset responses do not receive the full asset cache policy. | [Deployment: Worker configuration](DEPLOYMENT.md#worker-configuration) |
| `DASHBOARD-PAGE-SEMANTICS-01` | Each dashboard page has one described heading inside the main landmark, and navigation identifies the current destination. | [Dashboard page patterns](DASHBOARD-UI.md#page-patterns) |
| `DASHBOARD-RUN-CONTROLS-01` | Recent-run search, sorting, filtering, and actions use labelled native controls; result-count updates are announced politely. | [Dashboard page patterns](DASHBOARD-UI.md#page-patterns) |
| `DASHBOARD-RUN-METRICS-01` | Run age, queue duration, execution duration, and heartbeat age distinguish missing values from measured zero. | [Run operations: overview and refresh](RUN-OPERATIONS.md#overview-and-refresh) |
| `DASHBOARD-REFRESH-01` | The dashboard refreshes hourly, retains the manual refresh action, and explains the cadence accessibly. | [Dashboard page patterns](DASHBOARD-UI.md#page-patterns); [run operations](RUN-OPERATIONS.md#overview-and-refresh) |
| `DASHBOARD-OUTCOME-OVERVIEW-01` | Signed-in users can read retained outcome aggregates, including an explicit empty state when no outcome summaries exist. | [Dashboard page patterns](DASHBOARD-UI.md#page-patterns); [Dashboard endpoints](CONTRACT.md#public-endpoints) |
| `DASHBOARD-RUN-CARD-METADATA-01` | Run creation time stays visible while technical identifiers and detailed timestamps start collapsed in a disclosure. | [Dashboard page patterns](DASHBOARD-UI.md#page-patterns) |
| `DASHBOARD-PUBLISHED-URL-01` | Dashboard run details create published links only from validated HTTP(S) destinations. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components); [Dashboard endpoints](CONTRACT.md#public-endpoints) |
| `DASHBOARD-FAILURE-01` | Run failure messages appear in list and detail views as text. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components); [Dashboard endpoint projections](CONTRACT.md#public-endpoints) |
| `RUN-EVENT-PAGE-01` | Dashboard event pages indicate whether more events remain and provide a forward cursor. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints) |
| `RETENTION-REQUEST-01` | Old terminal run prompts are redacted while run identity and idempotency history remain available. | [Deployment: Worker configuration](DEPLOYMENT.md#worker-configuration) |
| `RUN-VALIDATE-01` | REST run requests are structurally validated before admission. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-ADMISSION-SIZE-01` | An oversized Queue message is not published and the run records admission failure. | [Transport contract: Queue message](CONTRACT.md#queue-message) |
| `RUN-ORIGIN-01` | Run provenance and idempotency scope derive from the authenticated credential; scoped Kaseki access cannot mutate another origin's run. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-RETRY-01` | A terminal run can be retried with canonical retry lineage, and an equivalent retry replays the same run. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-RETRY-ELIGIBILITY-01` | A nonterminal run cannot be retried. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-RETRY-ORIGIN-01` | A caller cannot retry a run owned by another origin. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-RETRY-TERMINAL-01` | Cancelled and admission-failed Kaseki runs are valid retry sources. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-ADMISSION-01` | Accepted REST runs persist and publish a versioned Queue message. | [Transport contract: run request and Queue message](CONTRACT.md#queue-message) |
| `QUEUE-MESSAGE-01` | Queue messages contain the validated request and stable run identity. | [Transport contract: Queue message](CONTRACT.md#queue-message) |
| `QUEUE-NATIVE-RECEIPT-01` | The native consumer ACKs only after a durable canonical receipt; duplicate or ACK-loss redelivery does not create a second receipt. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#local-rehearsal-coverage) |
| `QUEUE-NATIVE-RECONCILE-01` | An uncertain producer response keeps the same canonical run ID through receipt, admission reconciliation, and managed assignment. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#local-rehearsal-coverage) |
| `QUEUE-NATIVE-REORDER-01` | Out-of-order duplicate Queue deliveries preserve each canonical run and allow each run to be assigned at most once. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#local-rehearsal-coverage) |
| `WORKER-READ-01` | A worker can read the canonical state before execution. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `RUN-IDEMPOTENCY-01` | Equivalent normalized requests replay while retained; matching reuse after culling returns 410 without duplicate work, and key reuse for different work conflicts. | [Transport contract: run request](CONTRACT.md#run-request) |
| `QUEUE-RETRY-01` | Uncertain publication retries the same run ID and eventually fails admission. | [Transport contract: run request](CONTRACT.md#run-request) |
| `QUEUE-RETENTION-01` | A queued run older than the recovery interval is republished with the same run ID; recovery attempts are reserved once per interval and preserve `queuedAt`. | [Architecture: Queue retention and recovery](ARCHITECTURE.md#queue-retention-and-recovery) |
| `WORKER-CLAIM-01` | A claim is replay-safe and selects one worker. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-CLAIM-FENCE-00` | A worker cannot establish a second active claim using a reused worker identity. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-CLAIM-FENCE-01` | A stale same-worker start is rejected after an expired claim is replaced. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-CLAIM-FENCE-02` | Heartbeat and terminal callbacks carrying an obsolete claim token are rejected. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-CLAIM-FENCE-03` | A claim superseded after callback validation cannot commit the stale callback. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-CLAIM-ID-01` | Reusing a claim callback ID with a different lease conflicts. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-CLAIM-RACE-01` | Concurrent workers cannot both claim the same queued run. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-START-01` | Replaying a started callback preserves running state. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-START-02` | A started callback is rejected after its claim lease expires. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-EVENT-01` | Retried operational events are stored once. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-ARTIFACT-REPORT-01` | The dashboard timeline records bounded artifact upload outcomes before terminal completion. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `CALLBACK-IDEMPOTENCY-01` | Replaying a callback or event with the same ID and payload is safe. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-COMPLETE-01` | Completion callbacks are replay-safe and terminal runs reject late starts. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-FAIL-01` | Failure callbacks accept an exact retry. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `WORKER-PRESTART-FAIL-01` | An owned, live claimed run can record a pre-execution failure without entering running state. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks); [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `CANCEL-QUEUED-01` | Queued cancellation is terminal and rejects a late start. | [Transport contract: cancellation](CONTRACT.md#public-endpoints) |
| `CANCEL-RUNNING-01` | Running cancellation remains pending until the worker confirms it. | [Transport contract: cancellation](CONTRACT.md#public-endpoints) |
| `WORKER-CANCEL-01` | The worker can confirm cancellation through its callback route. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks) |
| `CANCEL-CAS-01` | A stale claimed-state cancellation cannot overwrite a run that has started. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `RUN-READ-REST-01` | REST history, detail, and unknown-run behavior are stable. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints) |
| `RUN-LIVENESS-01` | A stale heartbeat marks an active run suspect without changing lifecycle state or requeueing it; a later heartbeat restores healthy status. | [Transport contract: worker reads and callbacks](CONTRACT.md#worker-reads-and-callbacks); [Kaseki heartbeat policy](KASEKI-INTEGRATION.md#heartbeat-and-suspected-stalled-runs) |
| `RUN-LIVENESS-02` | A heartbeat reporting no active execution keeps the running run marked suspect. | [Kaseki heartbeat policy](KASEKI-INTEGRATION.md#heartbeat-and-suspected-stalled-runs) |
| `QUEUE-RECONCILE-01` | A stale admission is retried with the original run ID. | [Transport contract: run request](CONTRACT.md#run-request) |
| `WORKER-CLAIM-RECOVERY-01` | An abandoned claim expires and republishes the original run ID. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `FLEET-CLAIM-RECOVERY-01` | An expired unstarted managed claim can be replaced, while the prior signed claim callback is rejected by its fence. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#local-rehearsal-coverage) |
| `FLEET-DRAIN-01` | A draining node receives no new assignment and its current signed owner may finish cancellation. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#local-rehearsal-coverage) |
| `FLEET-ROLLBACK-01` | After managed assignment is disabled, the old claim path can take queued work without replacing a current managed owner. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#rollback-and-recovery) |
| `LIFECYCLE-RACE-01` | Competing terminal outcomes commit only one terminal event. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `UTCP-DISCOVERY-01` | `/utcp` returns a valid UTCP 1.0.0 manual with exactly five tools, configured absolute URLs, JSON schemas, HTTP mappings, and no credentials. | [UTCP discovery](UTCP.md#discovery-and-urls) |
| `UTCP-INTEROP-01` | The official TypeScript client discovers the manual and invokes a read and a state-changing tool over its HTTP plugin. | [UTCP TypeScript client example](UTCP.md#tested-typescript-client-example) |
| `UTCP-AUTH-01` | Agent routes require the client bearer credential, reject missing, invalid, worker, Kaseki, and OAuth credentials, report current client-token collisions as unavailable, and leave `/mcp` unavailable. | [UTCP authentication](UTCP.md#authentication) |
| `UTCP-CREATE-01` | Agent creation uses shared admission, defaults publication to `pr`, and preserves explicit test-specific publication settings. | [UTCP tool inventory](UTCP.md#tool-inventory) |
| `UTCP-IDEMPOTENCY-01` | Equivalent create requests replay, conflicting key reuse fails, and uncertain Queue retries preserve the existing admission response contract. | [UTCP run lifecycle and idempotency](UTCP.md#run-lifecycle-and-idempotency) |
| `UTCP-READ-01` | Agent run reads are bounded, cursor-paginated, sanitized, and restricted to retained history. | [UTCP data boundary](UTCP.md#data-boundary) |
| `UTCP-EVENTS-01` | Agent event pages are sequence-paginated and omit worker identity and unrestricted payloads. | [UTCP data boundary](UTCP.md#data-boundary) |
| `UTCP-CANCEL-01` | Agent cancellation uses canonical cancellation and run-origin checks. | [UTCP tool inventory](UTCP.md#tool-inventory) |
| `UTCP-ORIGIN-01` | Discovery URLs come from validated trusted configuration; production rejects loopback origins and local development permits explicit loopback only. | [UTCP discovery](UTCP.md#discovery-and-urls) |
| `UTCP-ORIGIN-02` | Agent runs have a stable server-derived origin, separate idempotency namespace, and cancellation ownership from the general client API. | [UTCP run lifecycle and idempotency](UTCP.md#run-lifecycle-and-idempotency) |
| `LIFECYCLE-TRANSITIONS-01` | The state machine permits the documented lifecycle transitions. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `LIFECYCLE-TERMINAL-01` | Terminal states cannot return to active states. | [Architecture: run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `RUN-ID-UUIDV7-01` | Run IDs encode the millisecond timestamp and sort across millisecond boundaries. | [Architecture: IDs, authentication, and compatibility](ARCHITECTURE.md#ids-authentication-and-compatibility) |
| `RUN-DISPLAY-ID-01` | Every run gets a stable, increasing Soyuz display ID while the UUID remains canonical. | [Transport contract: run request](CONTRACT.md#run-request); [Architecture: IDs](ARCHITECTURE.md#ids-authentication-and-compatibility) |
| `OAUTH-CONSENT-ESCAPE-01` | Dynamic consent metadata and form values are HTML-escaped before rendering. | [Deployment: OAuth consent security](DEPLOYMENT.md#oauth-consent-security) |
| `OAUTH-CONSENT-COPY-01` | Consent explains dashboard access in user-facing language without exposing internal scope identifiers. | [Deployment: OAuth consent security](DEPLOYMENT.md#oauth-consent-security) |
| `HTTP-BODY-01` | JSON body size is measured in bytes and capped at 96 KiB. | [Transport contract: errors](CONTRACT.md#errors) |
| `HTTP-BODY-02` | Oversized JSON bodies are cancelled as soon as streamed bytes exceed 96 KiB, even when Content-Length is inaccurate. | [Transport contract: errors](CONTRACT.md#errors) |
| `RUN-REPO-HTTPS-01` | REST and UTCP agent submissions accept HTTPS repository URLs and reject other URL schemes. | [Transport contract: run request](CONTRACT.md#run-request) |
| `RUN-RETRY-HTTPS-01` | A terminal legacy run with a non-HTTPS repository URL cannot be requeued through retry. | [Transport contract: run request](CONTRACT.md#run-request) |
| `OAUTH-RATE-LIMIT-01` | Public OAuth client registration is capped at 10 requests per connecting IP per minute. | [Architecture: ownership boundary](ARCHITECTURE.md#ownership-boundary) |
| `OAUTH-RATE-LIMIT-IP-01` | OAuth registration fails closed without a connecting IP and never shares a fallback rate-limit bucket. | [Architecture: ownership boundary](ARCHITECTURE.md#ownership-boundary) |
| `JEV-RATE-LIMIT-01` | Combined JEV decisions and feedback are capped at 5 requests per allowlisted GitHub user per minute. | [Architecture: ownership boundary](ARCHITECTURE.md#ownership-boundary) |
| `RATE-LIMIT-FAIL-CLOSED-01` | OAuth registration, JEV decisions, and JEV feedback return unavailable rather than bypassing throttling if their rate limiter fails. | [Architecture: ownership boundary](ARCHITECTURE.md#ownership-boundary) |
| `OPERATOR-JEV-SMOKE-01` | The bounded operator smoke accepts only an empty, query-free request after activation and operator auth; it fails closed on body bytes, read faults, cancellation, timeout, or expiry and calls Senku exactly once only for accepted input. | [Operator synthetic smoke](CONTRACT.md#operator-synthetic-smoke) |
| `ERRORS-01` | Invalid run requests return a stable 422 error response. | [Transport contract: errors](CONTRACT.md#errors) |
| `PUBLICATION-INTENT-01` | New publication intents require the current authenticated worker and claim, a verified private manifest, matching host validation evidence, and an exact destination/base/mode allowlist. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#manifest-provenance-and-authorization) |
| `PUBLICATION-INTENT-06` | The real local Soyuz Worker retains one claim-bound Testacoda intent across identical replay and leaves it pending with zero publisher attempts while dispatch is disabled. | [Publication manifest and intent](CONTRACT.md#publication-manifest-and-intent-additive-worker-contract) |
| `PUBLICATION-INTENT-06A` | The real local Soyuz Worker accepts the owner-approved Agentlab manifest and validation evidence unchanged, fences stale claims, and leaves no intent after altered evidence or confirmed pre-authorization cancellation. | [Publication manifest and intent](CONTRACT.md#publication-manifest-and-intent-additive-worker-contract) |
| `PUBLICATION-IMMUTABILITY-01` | Identical intent replay returns one stable publication ID; changed artifact, destination, mode, title, or body conflicts. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#immutable-request-identity) |
| `PUBLICATION-LEGACY-01` | A legacy completion with `publishedUrl`, a failed run, or a cancelled run never creates a Kirisame publication. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#legacy-publication-compatibility) |
| `PUBLICATION-STATE-01` | Publication failure and retry do not change a successful execution from `completed`. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#state-model-and-attempt-fencing) |
| `PUBLICATION-CAS-01` | One D1 fenced attempt owns dispatch; stale results cannot overwrite a newer attempt or terminal result. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#state-model-and-attempt-fencing) |
| `PUBLICATION-RETRY-01` | Uncertain outcomes retry the same immutable RPC; retryable errors back off and permanent conflicts block. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#retry-and-failure-classification) |
| `PUBLICATION-RPC-01` | Publisher responses must match the v1 schema, publication identity, repository, mode, and deterministic branch; PR success requires an open PR. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#mock-publisher-and-contract-compatibility) |
| `PUBLICATION-RETENTION-01` | Active/blocked publication manifests survive expiry and run culling; terminal artifacts remain at least 30 additional days and deletion retries. | [Kirisame publication lifecycle](KIRISAME-PUBLICATION.md#artifact-retention-and-run-culling) |
| `PUBLICATION-STATUS-01` | Client status is authenticated and bounded; it excludes manifest bytes and storage keys while preserving legacy `publishedUrl`. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints) |
| `DASHBOARD-PUBLICATION-01` | Dashboard lists and details expose bounded publication status separately from execution and omit private publication data. | [Transport contract: public endpoints](CONTRACT.md#public-endpoints); [run operations](RUN-OPERATIONS.md#overview-and-refresh) |
| `PUBLICATION-MIGRATION-01` | Migration `0009` is additive, applies after the prior history locally, and gates Worker release until production is separately migrated. | [Deployment: Worker configuration](DEPLOYMENT.md#worker-configuration) |

## Internal helper invariants

These tests protect implementation helpers and direct callers, but they do not represent behavior that a client can exercise through the JSON API. Keep them separate from user-facing requirement coverage when scoring the suite.

| ID | Requirement | Canonical source |
| --- | --- | --- |
| `QUEUE-NATIVE-METRICS-01` | Local D1 instrumentation counts native `.first()` calls as unmeasured, strictly records available `.all()`/`.run()`/`.batch()` metadata, rejects untracked batches and unsupported operations, and compares native `.first()` results with a same-query `.all()` emulator proxy without treating proxy rows as billed usage. | [Native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md#quota-worksheet) |

| ID | Internal invariant |
| --- | --- |
| `DEPLOY-D1-IDENTITY-01` | The deployment preflight confirms the configured D1 binding matches Cloudflare's database ID and name using the read-only token. |
| `DASHBOARD-AUTH-STATUS-01` | Dashboard API errors preserve their HTTP status for auth-state handling. |
| `DASHBOARD-AUTH-UI-01` | Dashboard auth controls render signed-out, busy, and signed-in states. |
| `DASHBOARD-AUTH-FLOW-01` | Dashboard sign-in displays the verified GitHub login; sign-out clears run data and requests token revocation. |
| `DASHBOARD-RUN-LIST-01` | Dashboard run-list requests encode status and cursor values safely. | [Dashboard endpoints](CONTRACT.md#public-endpoints) |
| `DASHBOARD-RUN-DISPLAY-01` | Run cards show the Soyuz display ID and provide a copy action for the canonical UUID. | [Run identifiers](CONTRACT.md#run-request) |
| `RUN-DISPLAY-ID-SCHEMA-01` | D1 rejects null display IDs so persisted runs retain their human-facing identifier. | [Display IDs migration](../migrations/0007_run_display_ids.sql) |
| `DASHBOARD-RUN-LIST-02` | Dashboard run-list state classification covers every lifecycle state and treats unknown states as inactive. | [Run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `DASHBOARD-PRESENTATION-01` | Dashboard filters and run cards use the same readable label and state-tone catalog. | [Run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `DASHBOARD-PRESENTATION-02` | Dashboard event, status, and run values are presented as readable labels. | [Run lifecycle](ARCHITECTURE.md#run-lifecycle) |
| `DASHBOARD-RUN-LIST-FLOW-01` | The dashboard pauses background refresh while hidden and supports cursor pagination and status filtering. | [Dashboard endpoints](CONTRACT.md#public-endpoints) |
| `DASHBOARD-RUN-EVENTS-01` | Expanding a run loads its details and supports cursor-based event history. | [Dashboard endpoints](CONTRACT.md#public-endpoints) |
| `DASHBOARD-URL-PRIMITIVE-01` | The dashboard URL helper strips credentials and request data, and accepts only HTTP(S) destinations. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `OAUTH-REVOKE-FORM-01` | Dashboard revocation submits the access token and public client ID to the provider endpoint. |
| `DASHBOARD-NOTICE-01` | The shared notice helper displays non-empty messages and clears the message when hidden. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `DASHBOARD-BUSY-CONTROL-01` | A busy button is disabled and uses its action label, then restores its idle label when complete. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `DASHBOARD-STATUS-TEXT-01` | Status labels are inserted as text rather than parsed as markup. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `DASHBOARD-CARD-SEMANTICS-01` | The shared card builder exposes article content through header, body, and footer sections. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `DASHBOARD-FACTS-SEMANTICS-01` | Labelled facts are represented as definition terms and descriptions. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `DASHBOARD-FIELD-A11Y-01` | Shared fields associate controls with visible labels, help text, and validation recovery text. | [Dashboard DOM components](DASHBOARD-UI.md#dom-components) |
| `UUID-VALIDATION-01` | The shared UUID validator accepts RFC UUID versions 1 through 8 with the RFC variant and rejects malformed values. | [Transport contract: run request](CONTRACT.md#run-request) |
| `DEPLOY-MIGRATION-IMPACT-01` | The pull request migration report identifies numbered changes and distinguishes new migrations, immutable-file edits, and no-change cases. | [Deployment: GitHub Actions deployment](DEPLOYMENT.md#github-actions-deployment) |
| `DEPLOY-SMOKE-CLI-01` | The production smoke CLI rejects invalid arguments, returns an exit code for the result, and reports failures without exposing unexpected upstream details. | [Authorized live acceptance check](DEPLOYMENT.md#authorized-live-acceptance-check) |
| `DASHBOARD-API-ENVELOPE-01` | The dashboard fetch helper unwraps a successful API `data` envelope. |
| `DASHBOARD-API-ERROR-01` | Non-success dashboard responses preserve their HTTP error and do not decode an error body as JSON. |
| `OAUTH-CONSENT-COOKIE-01` | A malformed cookie entry naming the consent binding is not duplicated. |
| `RUN-ID-BOUNDS-01` | The UUIDv7 encoder rejects timestamps outside its 48-bit field. |
| `SERIALIZE-CYCLE-01` | Stable serialization detects circular references. |
| `SERIALIZE-SHARED-01` | Reusing an object in separate branches is not mistaken for a cycle. |
| `SERIALIZE-ARRAY-01` | Stable serialization preserves nested array values and deterministic object-key ordering. |
| `SERIALIZE-SHA256-01` | The SHA-256 helper returns the standard hexadecimal digest. |
| `KASEKI-SIMULATOR-01` | The test-only Kaseki protocol simulator rejects unsupported Queue contract versions before making Soyuz requests. |
| `KASEKI-SIMULATOR-DATA-01` | The test-only Kaseki protocol simulator reports malformed successful worker-read envelopes clearly. |

## Private Agentlab producer export integration

`PUBLICATION-INTENT-06A` uses the owner-approved four-file Agentlab #56 export from producer revision `38ad8d87b459f355ccb3572fe306b3a4df776391`, pinned to Testacoda base `4b744aa54afb1d5acfc9436b8b9865febcb48127` and README blob `98b66347ab5b709095e62e5d827e3ae9b901f7ac`. The test checks the exact file set, verifies the index's file digests and pins, uploads the original manifest bytes to the local Worker, and forwards the validation evidence object unchanged through the existing callback. `index.json` remains provenance; the Worker performs its normal run, claim, base, digest, and evidence checks. The standalone diff remains private and is checked against its pinned digest; Soyuz's consumer contract takes the manifest's file content.

The bundle is not committed. Run the focused case with the private copy already available:

```sh
SOYUZ_AGENTLAB_EXPORT_DIR=/path/to/private/testacoda-producer-bundle npm run test:publication-intent-06-agentlab
```

Without `SOYUZ_AGENTLAB_EXPORT_DIR`, the case is skipped so ordinary CI does not substitute another fixture for the owner-approved export.

## Agentlab to Kirisame private request capture

The focused test starts from the unchanged verified #170 export, seeds its corresponding run and active claim in local D1, stores the original manifest in local R2, and submits the unchanged validation evidence through the real Worker. It captures the exact JSON string received by the test-only Kirisame service binding. The request body is written only when SOYUZ_KIRISAME_CAPTURE_PATH points to a fresh file in an owner-only directory outside the checkout. The raw request and export are never written to the repository or printed.

Redacted producer provenance:

- Rusty Fossil revision: 38ad8d87b459f355ccb3572fe306b3a4df776391 (Agentlab ARM64).
- Testacoda base: 4b744aa54afb1d5acfc9436b8b9865febcb48127.
- README base blob: 98b66347ab5b709095e62e5d827e3ae9b901f7ac.
- change.diff SHA-256: 0a1d68de3ae5a97f67bcfe5d45877cd27934fe09daf001358038789295ff2bfc.
- manifest.json SHA-256: 78f7e530420f59ce000dfca69f9d7219e5cc3f1ea4717105e10cd52933b19686.
- validation-evidence.json SHA-256: d2b03270f7f3cca6e014434eaaf20b053dd1f49e60c129a28dee968ba1e15e33.

For a private request file that Kirisame's test can consume, set the source directory to the existing verified export and choose a fresh capture path:

    capture_dir=$(mktemp -d /tmp/soyuz-kirisame.XXXXXX)
    chmod 700 "$capture_dir"
    SOYUZ_AGENTLAB_EXPORT_DIR=/path/to/private/testacoda-producer-bundle \
    SOYUZ_KIRISAME_CAPTURE_PATH="$capture_dir/request.json" \
      npm exec --yes --package=node@26 -- npm run test:publication-intent-07-kirisame

The capture is the request string received by the fake, without caller credentials. The test verifies the request fingerprint against the durable intent, then checks that a lost acknowledgement is retried byte-for-byte identically, a completed publication is not dispatched again, and cancelled or expired intents never reach the fake.

## Synthetic publication recovery after Worker restart

`PUBLICATION-RESTART-01` exercises the actual Soyuz Worker in a separate Wrangler test harness. It uses the checked-in synthetic Testacoda README and publication metadata, disposable local D1/R2, and a recording Kirisame service fake. The first Worker has dispatch disabled and leaves a single completed run's publication pending. The harness reloads the Worker with test-only dispatch enabled while preserving D1/R2; the reloaded Worker dispatches the same publication ID and request fingerprint once. Expired authorization and confirmed cancellation remain undispatched. The test has no Queue binding, provider credentials, production publisher, private export, or request capture.

Run only this synthetic case with:

```sh
npm run test:publication-intent-08-restart-recovery
```

The separate released-worker checklist is in [TESTACODA-RELEASED-WORKER-CHECKLIST.md](TESTACODA-RELEASED-WORKER-CHECKLIST.md). It is prepared for a later approved workload and is not run by this recovery test.
