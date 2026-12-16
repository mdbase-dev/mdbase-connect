## Changed

- Record drafts of a Private collection opened by `createMdbase` are kept in a store of their own for each account, installation and collection, and forgetting the collection removes them.
- An app client's record draft store now ends when its data is removed from the device, and a client that closes stores what was typed last before it stops.
