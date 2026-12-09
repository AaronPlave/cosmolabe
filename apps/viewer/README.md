# @cosmolabe/viewer

The standalone Three.js workspace and its framework-neutral embed use the same
Svelte interface. Start from the [viewer guide](../../docs/viewer-overview.md)
or the [embedding guide](../../docs/embedding.md).

From the repository root, install dependencies with Node.js 24+ and build the
libraries. Use `npm --prefix apps/viewer run dev` for local development and
`npm run build:embed` to build the workspace module and declarations. Run
`npm pack` here after the embed build to install a tarball in another application.

The root entry exports the mount API. The `./imagery-providers` subpath offers
optional trusted adapters; catalogs do not execute arbitrary plugins.
See [supported workflows](../../CAPABILITIES.md) for data and renderer limits.
