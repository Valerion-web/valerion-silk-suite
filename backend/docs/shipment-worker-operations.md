# Shipment worker operations

The worker is a separate PM2 application named `haston-shipment-worker`. Its
configuration requires an explicitly supplied UTC
`SHIPMENT_WORKER_CREATED_AT_CUTOFF`; choose and review this activation boundary
before starting it. Supply the timestamp through the process environment, not
by editing the configuration. The backend's existing protected runtime
environment must provide `DATABASE_URL` and Shiprocket credentials.

From `backend/`, after loading the approved runtime environment:

```sh
export SHIPMENT_WORKER_CREATED_AT_CUTOFF='<approved-UTC-cutoff>'
pm2 start ecosystem.shipment-worker.config.cjs
pm2 describe haston-shipment-worker
pm2 logs haston-shipment-worker
```

Replace the placeholder with a valid timestamp such as
`YYYY-MM-DDTHH:MM:SSZ` before running the start command. The worker starts with
concurrency 1. Do not start a second copy or enable the worker through the API
server configuration.

## Singleton ownership and monitoring

Designate exactly one production host and one PM2 daemon as the owner of this
worker. Keep a deployment inventory/ownership record, restrict who can start
the worker, and ensure deployment automation, failover hosts, and other PM2
daemons cannot start another copy. Before moving ownership to another host,
stop the worker on the current host and verify it has exited before starting
the replacement.

`instances: 1` limits this PM2 application to one instance managed by that
PM2 daemon only. It is not a global distributed singleton guarantee: a
different host or PM2 daemon can start another instance. Prevent that through
host ownership and operational controls; do not rely on the PM2 instance
setting alone.

Monitor and alert on:

- The worker unexpectedly stopping or remaining stopped.
- Repeated process restarts or reaching PM2's unstable-restart limit.
- Shipment backlog age and growth, including the oldest eligible shipment.
- `IN_FLIGHT` and `RECONCILIATION_REQUIRED` records that persist beyond the
  expected processing/reconciliation window.

Escalate a prolonged or unknown Shiprocket outcome to the shipment operations
owner. Stop and prevent all worker instances from restarting, establish
whether any provider request may still be in flight, and obtain provider
evidence. Record the outcome through the authorized reconciliation process.
Do not retry unless provider absence is confirmed and the required audited
decision is recorded. Never automatically clear a lease or retry an ambiguous
shipment; an approved lease release must leave the provider outcome blocked
and unknown.

For planned shutdown, stop this application with PM2 and allow its SIGTERM
grace period (120 seconds). The worker stops polling and waits for active
shipment processing before disconnecting Prisma. If it does not exit within
that grace period, treat any authorized/in-flight shipment as having an
`UNKNOWN` provider outcome; establish all workers are stopped before provider
reconciliation. If PM2 forcefully terminates the process after `kill_timeout`,
treat every authorized/in-flight submission as `UNKNOWN` until provider
reconciliation determines the outcome. Do not clear leases or make the
shipment retryable merely to recover the process.

PM2 restarts the worker after unexpected exits, with a five-second delay and a
bounded unstable-restart count. Process restarts do not reset shipment state:
the worker selects only eligible `PENDING` and `RETRY_SCHEDULED` shipments.
`UNKNOWN` and other in-flight/reconciliation-required submissions must remain
blocked until an audited provider reconciliation confirms the outcome.
