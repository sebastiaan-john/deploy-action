# Deploy Action

Publish and verify signed container releases from GitHub Actions. Build and push each image first. Pass its digest to this Action.

## Release a service

Register a GitHub CI rule in Deploy for your repository, workflow file, branch, environment and service list. Pin the repository and owner IDs. Put the Ed25519 signing key in a protected GitHub environment as `RELEASE_PRIVATE_KEY`. Restrict that environment to the deployment branch.

Replace `FULL_COMMIT_SHA` with a reviewed commit from this repository.

```yaml
jobs:
  release:
    needs: build
    runs-on: ubuntu-latest
    environment: deploy-production
    permissions:
      id-token: write
    steps:
      - uses: sebastiaan-john/deploy-action@FULL_COMMIT_SHA
        with:
          origin: https://deploy.example.com
          workspace: shop
          private-key: ${{ secrets.RELEASE_PRIVATE_KEY }}
          services: |
            [
              {
                "service": "shop/production/web",
                "repository": "ghcr.io/example/shop",
                "digest": "${{ needs.build.outputs.digest }}",
                "verify": { "url": "https://shop.example.com/health" }
              }
            ]
```

GitHub OIDC authenticates the workflow. The runner signs each manifest locally. The Action deploys services in order, waiting for each to verify before starting the next. All services must belong to one project and environment. The optional HTTPS probe requires a successful response with the active job ID in `x-deploy-release`. A failed check stops the sequence. Earlier successful releases stay active.

Add `"require": ["storage", "canary"]` to a service to require verified writable mounts and a healthy Docker health check. You can require either check alone. Missing evidence fails verification even if the host reports the service ready.

Use `mode: preflight` before the build to check access and existing workloads without publishing. Omit digests for that step. Use `mode: report` with `status` to send build status. The `releases` output is a JSON array with service, release, job and skipped fields.

See [action.yml](action.yml) for inputs and runtime versions.
