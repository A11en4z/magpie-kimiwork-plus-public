# Compatibility and known limitations

- Native model-menu preview supports Windows x64. The bundled KimiWork + background component has version 1.1.17. Its release archive and executable checksums are recorded in the [component provenance](vendor/kimiwork-plus/README.md).
- The directory follows the Magpie gateway catalog visible to the Kimi Agent. The plugin requires context-window metadata for menu entries. The bundled workspace API accepts writes of up to 32 KiB.
- Some existing installations can retain imported model entries after a direct plugin disable. Switch to fixed mode and confirm that the directory was released before disabling or removing the preview.
- Compatibility depends on the local Kimi Work runtime and its import support. If Kimi reports that a restart is required, let active Work tasks finish before restarting. See the [plugin documentation](README.md) for local state and recovery.

The package's automated checks use synthetic catalogs, requests and local configuration. From the repository root, run `bun test packages/kimi-desktop`. The native-menu, settings and package tests can be run independently of the desktop application.
