# Docker system package sources

For a release such as `debugmcp/mcp-debugger:1.2.3`, use the matching
`debugmcp/mcp-debugger:1.2.3-sources` tag on Docker Hub. Replace `1.2.3` below
with the full release version. The companion contains Ubuntu package sources
for both Linux architectures, Pebble with its Go dependencies, and a
`manifest.json` listing the runtime digests, versions, URLs and SHA-256 hashes.

```sh
version=1.2.3
id=$(docker create --platform linux/amd64 "debugmcp/mcp-debugger:${version}-sources" /unused)
docker cp "$id:/sources" ./image-sources
docker rm "$id"
```

The runtime image includes package license texts in
`/usr/share/doc/*/copyright` and `/usr/share/common-licenses`.
