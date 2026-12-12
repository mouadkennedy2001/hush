// Build entry for the browser SFU client bundle.
// `npm run build:sfu-client` bundles mediasoup-client (CJS lib/) into a
// single ESM file at public/js/vendor/mediasoup-client.js so the browser
// never needs a bundler at runtime. The committed bundle is what ships.
export { Device, version, detectDevice } from 'mediasoup-client';
