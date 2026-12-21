import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import type { JSX } from "react";
import type { Host } from "./host";
import type { Failure } from "./model";

/** Says why a call did not answer, with the way to approve a collection whose access lapsed. */
export function Problem({ host, failure }: { readonly host: Host; readonly failure: Failure }): JSX.Element {
  useLingui();
  return <div className="view-problem" role="alert">
    <span>{failure.message || t`The collection could not answer.`}</span>
    {failure.link && <button type="button" className="mdbase-button is-primary" onClick={() => host.openLink(failure.link!)}>
      <span className="mdbase-button-label">{t({ message: "Approve again", context: "Opens the approval page for a collection whose access lapsed" })}</span>
    </button>}
  </div>;
}
