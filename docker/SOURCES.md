# Docker system package sources

Each Docker release after 0.27.2 has a matching `<version>-sources`
tag on Docker Hub. 0.27.2 and earlier releases get source tags as we backfill them.
Use the full version, including any prerelease suffix. The companion includes
Ubuntu sources for all runtime platforms, Pebble with its Go dependencies,
and a `manifest.json` listing runtime digests, versions, URLs and SHA-256 hashes.

Choose a new destination directory and replace `0.27.2` with your release version.

```sh
version=0.27.2
mkdir ./image-sources
id=$(docker create --platform linux/amd64 "debugmcp/mcp-debugger:${version}-sources" /unused)
docker cp "$id:/sources/." ./image-sources/
docker rm "$id"
```

The runtime image carries Ubuntu package license texts in
`/usr/share/doc/*/copyright` and `/usr/share/common-licenses`.
Pebble uses GPL 3.0. Its license is in the Pebble source archive and at
`/usr/share/common-licenses/GPL-3` in the runtime image.
