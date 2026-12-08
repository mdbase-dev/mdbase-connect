## Fixed

- Editor and SDK rooms: losing the network in a browser while typing in a note someone else has open no longer ends in a "This note changed elsewhere" choice. The earlier fix did not take effect in browsers, where the room could not tell that the network was gone. A record session now reads one signal for it, `client.ledger.getSnapshot().deferred`, and the Editor leaves a room alone for as long as the session keeps a copy of its typing on the device.
