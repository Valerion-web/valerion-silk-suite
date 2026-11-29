const cutoff = process.env.SHIPMENT_WORKER_CREATED_AT_CUTOFF
const cutoffPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const fractionalSeconds = cutoff?.match(/\.(\d{1,3})Z$/)?.[1] ?? ''
const parsedCutoff = typeof cutoff === 'string' && cutoffPattern.test(cutoff)
  ? new Date(cutoff)
  : null

if (
  !parsedCutoff
  || !Number.isFinite(parsedCutoff.getTime())
  || parsedCutoff.toISOString().slice(0, 19) !== cutoff.slice(0, 19)
  || parsedCutoff.getUTCMilliseconds() !== Number(fractionalSeconds.padEnd(3, '0') || 0)
) {
  throw new TypeError('Supply a valid UTC SHIPMENT_WORKER_CREATED_AT_CUTOFF before starting the worker.')
}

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
    env: {
      SHIPMENT_WORKER_ENABLED: 'true',
      SHIPMENT_WORKER_CREATED_AT_CUTOFF: cutoff,
      SHIPMENT_WORKER_CONCURRENCY: '1',
    },
  }],
}
