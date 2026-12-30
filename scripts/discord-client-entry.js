// Browser bundle entry for the Discord Embedded App SDK.
// Bundled locally with esbuild so Hush's strict CSP (script-src 'self') works
// and Discord Activities do not depend on an external CDN.
import * as DiscordEmbeddedAppSDK from '@discord/embedded-app-sdk';

window.DiscordEmbeddedAppSDK = DiscordEmbeddedAppSDK;
