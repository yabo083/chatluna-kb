# chatluna-plugin-kb

ChatLuna v2 knowledge-base plugin: WeKnora REST tools, managed `weknora-lite` engine, and WebUI install wizard.

## Install

```
npm install chatluna-plugin-kb
```

The plugin defaults to `managed-lite`: it downloads the matching engine package from the release
manifest (`yabo083/weknora-lite-kb`), verifies SHA-256, and manages the process from ChatLuna.
`external` and `systemd` modes remain available for advanced deployments.

## Publish (OIDC trusted publishing)

Configure this repository and workflow (`publish.yml`) as the npm trusted publisher, then run the
workflow manually. The workflow uses `npm publish --provenance --access public` with `id-token: write`.

Local dry run: `npm pack && npm publish --dry-run`.
