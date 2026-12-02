## Added

- UI: `@mdbase-dev/ui/room` binds a CodeMirror 6 editor to the text of a live room with `roomBinding(text)`. The room's text can be a part of the editor's document (`editorFrom`) and the document a part of the text (`textFrom`), changes from others stay out of the editor's undo history, and `onSelection` with the `showRoomPeers` effect draws the others' cursors from presence. The entry takes `yjs` as an optional peer dependency.
