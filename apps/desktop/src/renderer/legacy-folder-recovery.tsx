import { Trans } from "@lingui/react/macro";
import React, { useEffect, useState } from "react";

const explained = "legacy-upgrade-sign-in-explained";
const dismissed = "legacy-upgrade-folders-dismissed";

export function LegacyFolderRecovery({ signedIn, busy, onAct }: {
  signedIn: boolean;
  busy: boolean;
  onAct: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const [offer, setOffer] = useState<LegacyRecovery | null>(null);
  const [showExplanation] = useState(() => !localStorage.getItem(explained));
  const [hidden, setHidden] = useState(() => !!localStorage.getItem(dismissed));
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setOffer(null);
    if (hidden) return;
    const check = async () => {
      try {
        const next = await window.mdbaseConnect.legacyFolders();
        if (!active) return;
        setOffer(next);
        if (next.phase === "waiting" || (next.phase === "sign_in" && signedIn)) {
          timer = setTimeout(check, 5000);
        }
      } catch {
        if (active) timer = setTimeout(check, 5000);
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [signedIn, hidden]);

  useEffect(() => {
    if (offer?.phase === "sign_in" && !signedIn && showExplanation) localStorage.setItem(explained, "1");
  }, [offer, signedIn, showExplanation]);

  if (hidden || !offer) return null;
  if (!signedIn && offer.phase === "sign_in" && showExplanation) {
    return <p className="mdbase-message"><Trans>This computer used an older version of Connect. Sign in again to reconnect your local folders.</Trans></p>;
  }
  if (!signedIn || offer.phase !== "folders") return null;
  return <section className="mdbase-card">
    {offer.folders.length > 0 && <h2><Trans>Reconnect local folders</Trans></h2>}
    {offer.folders.map((folder) => <div className="setting-row" key={folder.id}>
      <span>{folder.path}</span>
      <button className="mdbase-button" disabled={busy} onClick={() => void onAct(async () => {
        if (await window.mdbaseConnect.reconnectFolder(folder, offer.epoch)) {
          setOffer(await window.mdbaseConnect.legacyFolders());
        }
      })}><Trans>Reconnect</Trans></button>
    </div>)}
    <p><Trans>After reconnecting your folders, open Computers in the Portal and remove the old computer.</Trans></p>
    <button className="mdbase-button is-tertiary" disabled={busy} onClick={() => {
      localStorage.setItem(dismissed, "1");
      setHidden(true);
    }}><Trans>Dismiss</Trans></button>
  </section>;
}
