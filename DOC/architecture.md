# Architecture

The HTTP layer owns request parsing, bounded body reads, status mapping, and route dispatch. `TransportStore` is the domain boundary: it validates relationships, rejects duplicate/capacity-exceeding writes, assigns monotonically increasing telemetry cursors, and trims telemetry to the newest 1,000 samples.

Fleet, route, and stop resources are held in bounded maps. Routes may only reference registered stops; telemetry may only reference registered fleet vehicles and, when supplied, registered routes/stops. All request bodies and coordinates are validated before storage.

The telemetry read path supports bounded cursor pagination. The SSE path subscribes before replaying retained events, ignores any replay/live duplicate at the cursor boundary, emits cursor values as SSE IDs, and releases subscriptions and heartbeat timers when clients disconnect. Concurrent streams are capped to bound per-connection resources. State is intentionally process-local; this starter does not claim durable persistence or multi-process consistency.

## HTTP boundary

```text
HTTP request -> bounded JSON parser -> resource validation -> TransportStore
                                                |-> cursor query
                                                |-> SSE subscription
```

A future durable deployment can replace the store while preserving the endpoint contracts; authentication, persistence, and fleet-provider integrations are out of scope.
