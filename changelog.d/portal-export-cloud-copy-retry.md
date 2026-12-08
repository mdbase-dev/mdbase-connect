## Fixed

- Export as zip no longer fails with "connection closed during the handshake" when a Cloud copy is exported again. The portal now waits, for up to 30 seconds, for the cloud copy to accept the export's new access. If the connection drops partway through, it reconnects and downloads the interrupted file again. If a file still can't be read, the error names it.
