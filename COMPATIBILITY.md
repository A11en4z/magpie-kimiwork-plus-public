# Compatibility and known limitations

- Native model-menu preview supports Windows x64. The user needs either permission to run an interactive, limited-privilege Task Scheduler task or a running Explorer desktop at ordinary user privilege. The bundled KimiWork + background component has version 1.1.17. Its release archive and executable checksums are recorded in the [component provenance](vendor/kimiwork-plus/README.md).
- The directory follows the Magpie gateway catalog visible to the Kimi Agent. The plugin requires context-window metadata for menu entries. The bundled workspace API accepts writes of up to 32 KiB.
- Some existing installations can retain imported model entries after a direct plugin disable. Switch to fixed mode and confirm that the directory was released before disabling or removing the preview.
- Compatibility depends on the local Kimi Work runtime and its import support. If Kimi reports that a restart is required, let active Work tasks finish before restarting. See the [technical documentation](TECHNICAL.md) for local state and recovery.

- The Windows handoff covers the Magpie host change. A forced host exit can interrupt an HTTP stream that has already reached the upstream gateway. The bridge sends queued requests once and returns HTTP 503 when the wait expires.
- A Kimi `koffi.node` crash follows a separate native failure path. Windows Application events 1000 and 1001 can distinguish this failure from a host change.

The package's automated checks use synthetic catalogs, requests and local configuration. From the repository root, run `bun test`. The native-menu, settings and package tests can be run independently of the desktop application.
