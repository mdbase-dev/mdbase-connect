# Record links

Use **Copy record link** in Editor to share a link outside a collection.
**Copy wikilink** still copies a portable path for Markdown. Neither action
edits the document or changes access.

The URL on the collection's Connect origin has this form.

```text
/open#record=<collection-uuid>/<record-uuid>[&kind=manuscript][&choose=1]
```

The two UUIDs survive a move or rename. Deleting and recreating a note at
the same path gives it a different identity. Anyone holding the link can
see the IDs and the optional manuscript hint. They cannot read the note
without their own access. The fragment stays out of HTTP requests and
referrers. Sign-in uses a one-time, tab-local handle to resume the link.

Connect checks the signed-in account's current collection and app access.
It uses the managed environment's official origins. Editor handles ordinary
records. Editor adds the manuscript hint only for a type implementing a
supported Writer contract. Writer checks the current binding itself since a
record can change type after the link was copied. Apps without a way to
present this record are omitted.

**Remember** applies in this browser to this account, collection and kind.
Use **Open with…** in Editor to bypass a default, pick a new one or select
**Always ask**. An unavailable app loses its default on the next check.

## App handoff

The destination receives its normal `?collection=<collection-uuid>` and
`#record=<collection-uuid>/<record-uuid>`. Editor also gets its existing
Connect server parameter. The destination checks its own SDK connection,
matches the collection and resolves the ID using that connection. A missing
record or a mismatched lease must never open a replacement at the old path.
Account access can exist on a different device, so normal device approval
and connection screens still apply. The chooser needs an online account
check, even if the app has an offline copy.

Roll out the destination builds before the chooser. Older builds do not
recognize the record fragment. The existing Editor `#note=` and Writer
`?manuscript=` routes remain available.
