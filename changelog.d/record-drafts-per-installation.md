## Changed

- SDK: web apps keep unsaved record drafts in a store of their own installation and collection, which sign-out, removing a collection's access and replacing an installation now erase. Sign-out also clears the browser's shared draft store that earlier builds used. `ClientOptions.drafts` sets where a client's record drafts persist.
