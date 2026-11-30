module.exports = {
  apps: [{
    name: 'haston-shipment-worker',
    script: './scripts/shipment-worker.js',
    cwd: __dirname,
    exec_mode: 'fork',
    instances: 1,
    watch: false,
    autorestart: true,
    max_restarts: 10,
    min_uptime: '10s',
    restart_delay: 5_000,
    kill_signal: 'SIGTERM',
    kill_timeout: 120_000,
    stop_exit_codes: [0],
    env: {
      SHIPMENT_WORKER_ENABLED: 'false',
      SHIPMENT_WORKER_CREATED_AT_CUTOFF: 'APPROVAL_REQUIRED',
      SHIPMENT_WORKER_CONCURRENCY: '1',
    },
  }],
}
