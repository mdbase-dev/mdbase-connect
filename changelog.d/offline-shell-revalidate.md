## Changed

- The SDK's offline shell installer revalidates each pinned asset instead of always downloading it again. On a cold visit it reuses what the page already fetched, such as its own bundle or Reader's idle PDFium prefetch, when the origin answers 304. Each asset is still checked against the release manifest's SHA-256 before it is cached.
