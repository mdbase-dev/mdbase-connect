## Changed

- The Portal's content-hashed files under `/assets/` are served with `cache-control: public, max-age=31536000, immutable`, so browsers stop revalidating them on every page load. `index.html` and other files keep `public, max-age=0`.
