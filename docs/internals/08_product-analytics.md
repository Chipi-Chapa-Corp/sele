# Telemetry in Sele

Sele keeps runtime diagnostics on the host. The server's analytics service declines events,
including agent feedback, so callers that persist a report can keep their local copy. Browser
trace submissions from older clients can still reach the host's local trace file. Old mobile
telemetry requests are acknowledged and dropped by the relay.

The desktop, server, web, and mobile runtimes install no network exporters. Keep this invariant
when merging upstream changes or adding SDKs. WebSocket connections send credentials and
protocol capabilities needed for the connection. Analytics-only identity and device metadata
stay out of the socket URL.
