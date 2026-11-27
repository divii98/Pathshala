// OpenTelemetry bootstrap (traces + metrics -> Grafana Cloud OTLP). Loaded with `node --import ./server/telemetry.js`
// so it runs BEFORE express/pg are imported. It is a no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
// dotenv is loaded here too because this file runs before server/index.js reads the environment.
import 'dotenv/config'
import { register } from 'node:module'

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  process.env.OTEL_SERVICE_NAME ||= 'pathshala'
  // Keep local-dev and production telemetry apart (they share one database, so they are easy to confuse).
  process.env.OTEL_RESOURCE_ATTRIBUTES ||= `deployment.environment=${process.env.OTEL_ENV || process.env.NODE_ENV || 'local'}`
  // The exporters read OTEL_EXPORTER_OTLP_ENDPOINT / _HEADERS / _PROTOCOL from the environment themselves.

  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url)
  const { NodeSDK } = await import('@opentelemetry/sdk-node')
  const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-proto')
  const { OTLPMetricExporter } = await import('@opentelemetry/exporter-metrics-otlp-proto')
  const { PeriodicExportingMetricReader } = await import('@opentelemetry/sdk-metrics')
  const { HttpInstrumentation } = await import('@opentelemetry/instrumentation-http')
  const { ExpressInstrumentation } = await import('@opentelemetry/instrumentation-express')
  const { PgInstrumentation } = await import('@opentelemetry/instrumentation-pg')

  // Health probes and Vite dev assets would otherwise swamp the free-tier quota.
  const noise = /^\/(api\/health|@vite|@react-refresh|@id|src\/|node_modules\/|favicon)/

  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    metricReader: new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter(), exportIntervalMillis: 60_000 }),
    instrumentations: [
      // Headers, cookies and bodies are never recorded. pg spans carry the SQL text only, never bind values.
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => noise.test(req.url ?? '') }),
      new ExpressInstrumentation(),
      new PgInstrumentation(),
    ],
  })
  sdk.start()
  console.log(`Telemetry enabled -> ${process.env.OTEL_EXPORTER_OTLP_ENDPOINT} (${process.env.OTEL_SERVICE_NAME})`)

  const shutdown = () => sdk.shutdown().catch(() => {}).finally(() => process.exit(0))
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}
