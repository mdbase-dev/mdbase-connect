import { LocaleProvider } from "@mdbase-dev/i18n/react";
import { runtime } from "./i18n";
import { t } from "@lingui/core/macro";
import { useLocaleRevision, i18n } from "@mdbase-dev/ui/i18n";
import "@mdbase-dev/ui/fonts.css";
import "@mdbase/connect-ui/styles.css";
import "@mdbase-dev/ui/motion.css";
import React from "react";
import { createRoot } from "react-dom/client";
import {
  ForgotPassword,
  Login,
  ResetPassword,
  Signup,
  Unsubscribe
} from "./auth-view";
import { Pairing } from "./authority-workflows";
import { Authorization, DeviceAuthorization } from "./authorization-view";
import {
  capturePortalBootstrapSecrets,
  type PortalBootstrapSecrets
} from "./portal-model";
import { GettingStarted } from "./onboarding-view";
import "./styles.css";
import "./authorization.css";

import { ConnectApp } from "./ConnectApp";
import { OpenRecord } from "./OpenRecord";
import { restoreRecordLink } from "./record-handlers";
import { clearOverviewPreview } from "./overview-cache";

function Portal({ bootstrapSecrets }: { bootstrapSecrets: PortalBootstrapSecrets }) {
  useLocaleRevision();
  const pairingId = location.pathname.match(/^\/pair\/([0-9a-f-]+)$/i)?.[1];
  const authorizationId = location.pathname.match(/^\/authorize\/([0-9a-f-]+)$/i)?.[1];
  if (location.pathname === "/open") return <OpenRecord />;
  if (location.pathname === "/login") return <Login />;
  if (location.pathname === "/signup") return <Signup
    invitationToken={bootstrapSecrets.invitationToken}
    verificationToken={bootstrapSecrets.verificationToken}
  />;
  if (location.pathname === "/getting-started") return <GettingStarted />;
  if (location.pathname === "/forgot-password") return <ForgotPassword />;
  if (location.pathname === "/reset-password") return <ResetPassword resetToken={bootstrapSecrets.resetToken} />;
  if (location.pathname === "/unsubscribe") return <Unsubscribe unsubscribeToken={bootstrapSecrets.unsubscribeToken} />;
  if (location.pathname === "/device") return <DeviceAuthorization />;
  if (pairingId) return <Pairing pairingId={pairingId} />;
  if (authorizationId) return <Authorization requestId={authorizationId} />;
  return <ConnectApp />;
}

function LocalizedPortal({ bootstrapSecrets }: { bootstrapSecrets: PortalBootstrapSecrets }) {
  const revision = useLocaleRevision();
  const [languageError, setLanguageError] = React.useState(false);
  React.useEffect(() => setLanguageError(false), [revision]);
  const showLanguageError = React.useCallback(() => setLanguageError(true), []);
  return <LocaleProvider runtime={runtime} onError={showLanguageError}>
    {languageError && <p role="alert">{t(i18n)`The language could not be loaded. Choose it again using the language setting.`}</p>}
    <Portal bootstrapSecrets={bootstrapSecrets} />
  </LocaleProvider>;
}

const bootstrapSecrets = capturePortalBootstrapSecrets();
if (location.pathname === "/open") restoreRecordLink();
if (location.pathname === "/login" || location.pathname === "/signup") clearOverviewPreview();
createRoot(document.getElementById("root")!).render(
  <React.StrictMode><LocalizedPortal bootstrapSecrets={bootstrapSecrets} /></React.StrictMode>
);
