import { t } from "@lingui/core/macro";
import type { JSX } from "react";
import { i18n, useLocaleRevision } from "./i18n.js";

/** Byte counts refer to the transfer of this file, independently of its receipt.
 * Use confirming once the upload returns, including for a zero-byte file. */
export type UploadProgressState =
  | { phase: "preparing" | "confirming" }
  | { phase: "transferring"; transferredBytes: number; totalBytes: number };

export function UploadProgress({ name, state, onStop }: {
  readonly name: string;
  readonly state: UploadProgressState;
  /** Stops this operation. Once submitted, stopping the wait does not undo the file. */
  readonly onStop: () => void;
}): JSX.Element {
  useLocaleRevision();
  const transferring = state.phase === "transferring";
  const confirming = state.phase === "confirming" ||
    (transferring && state.totalBytes > 0 && state.transferredBytes >= state.totalBytes);
  const label = confirming ? t({ message: `Waiting for confirmation of “${name}”…`, context: "File upload progress" })
    : transferring ? t({ message: `Uploading “${name}”…`, context: "File upload progress" }) : t({ message: `Preparing “${name}”…`, context: "File upload progress" });
  const fraction = transferring && state.totalBytes > 0 && !confirming
    ? state.transferredBytes / state.totalBytes : undefined;

  return <div className="mdbase-upload-progress">
    <div role="status">
      <span>{label}</span>
      {fraction !== undefined && <span>{new Intl.NumberFormat(i18n.locale, {
        style: "percent", maximumFractionDigits: 0,
      }).format(Math.min(0.99, fraction))}</span>}
      <progress max={1} value={fraction} aria-label={label} />
    </div>
    <button type="button" className="mdbase-button is-secondary" onClick={onStop}>
      {confirming ? t({ message: "Stop waiting", context: "File upload progress" }) : t({ message: "Stop upload", context: "File upload progress" })}
    </button>
  </div>;
}
