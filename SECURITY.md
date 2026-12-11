# Security

## What the device exposes

The device runs a small web server so the editor and performer screen can
open in your browser. It listens on `127.0.0.1` only, so other machines on
the network cannot reach it, and every session uses a random token. It makes
no outbound connections: no telemetry, no update check, no account.

## Reporting a problem

Please do not open a public issue for a security problem. Use the private
[security advisory form](https://github.com/neokruncher/performance-arranger/security/advisories/new).
Say what you found and how to reproduce it. This is a spare-time project;
expect a first answer within about two weeks.

Only the latest release is supported.
