# Telemetry and diagnostics

Sele disables product analytics, crash uploads, connection trace export, and OpenTelemetry export.
Saved collector URLs and telemetry environment variables cannot enable sending. The server keeps
local diagnostics available in **Settings → Maintenance → Diagnostics**. Mobile startup logs can
still be copied from **Settings → About → Diagnostics**.

Network features such as agent providers, T3 Connect, notifications, and updates still use their
respective services. See [Publish agent activity](./mobile-notifications.md) for what the host
shares when you enable mobile notifications and live activities.
