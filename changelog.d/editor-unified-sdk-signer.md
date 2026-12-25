## Changed

- The Editor publisher accepts an SDK original signed by the unified `publish-npm.yml` publisher at its exact version tag, with the protocol and UI taken from npm at the same release and authenticated against the same signer and source commit. Originals signed by `publish-sdk-npm.yml` remain valid.
- The server and MCP images copy the Editor's whole vendor directory, so an SDK repin no longer rewrites the Docker recipes.
