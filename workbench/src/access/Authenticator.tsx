import { PasswordField } from "./PasswordField";
import { lazy, Suspense, useState, type FormEvent } from "react";
import { LoadingState } from "../ui/LoadingState";
import { requestAccountChange } from "../navigationDecision";
import { confirmMfa, disableMfa, startMfa } from "../auth";
import { Banner, Dialog } from "../ui";
import { Field } from "./ActionDialog";
import { errorText } from "./api";
import "./access.css";

const QRCodeSVG = lazy(() => import("qrcode.react").then(({ QRCodeSVG }) => ({ default: QRCodeSVG })));

type Props = { enabled: boolean; close: () => void; onSessionEnded?: () => void };

export function Authenticator({ enabled, close, onSessionEnded }: Props) {
  const [setup, setSetup] = useState<{ secret: string; uri: string; expires: number } | null>(null);
  const [busy, setBusy] = useState(false), [error, fail] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget, data = new FormData(form);
    setBusy(true);
    fail("");
    try {
      if ((enabled || setup) && !await requestAccountChange()) return;
      if (enabled) {
        await disableMfa(String(data.get("password")), String(data.get("code")).trim());
        onSessionEnded?.();
      } else if (setup) {
        await confirmMfa(String(data.get("code")).trim());
        onSessionEnded?.();
      } else {
        const enrollment = await startMfa(String(data.get("password")));
        form.reset();
        setSetup(enrollment);
      }
    } catch (e) {
      fail(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open compact title={enabled ? "Disable authenticator" : "Set up authenticator"} icon="lock"
      subtitle={enabled ? undefined : setup ? "Step 2 of 3 · Pair your app" : "Step 1 of 3 · Confirm your password"}
      onClose={() => { if (!busy) close(); }}>
      <form onSubmit={submit} className="access-form">
        {enabled
          ? <p>Confirm your password and a current authenticator or recovery code. You will be signed out on all devices.</p>
          : !setup && <p>Use an authenticator app to add a verification step to your account.</p>}
        {!setup && (
          <PasswordField label="Current password" name="password" current />
        )}
        {setup && (
          <>
            <p>Scan this QR code in your authenticator app, then enter the code it shows for DOZO.</p>
            <Suspense fallback={<LoadingState label="Preparing QR code…" />}>
              <QRCodeSVG className="authenticator-qr" value={setup.uri} size={184} level="M" marginSize={4}
                role="img" aria-label="Authenticator setup QR code" />
            </Suspense>
            <details className="authenticator-manual">
              <summary>Enter a setup key instead</summary>
              <p>Add a time-based key in your app and name it DOZO.</p>
              <code className="access-secret">{setup.secret}</code>
            </details>
          </>
        )}
        {(setup || enabled) && (
          <Field label={enabled ? "Authenticator or recovery code" : "Six-digit authenticator code"}>
            <input className="input mono" name="code" required autoComplete="one-time-code"
              inputMode={enabled ? "text" : "numeric"} pattern={enabled ? undefined : "[0-9]{6}"} />
          </Field>
        )}
        {error && <Banner tone="danger">{error}</Banner>}
        <div className="access-actions">
          {setup && <button className="btn" type="button" disabled={busy}
            onClick={() => { setSetup(null); fail(""); }}>Start over</button>}
          <button className="btn" type="button" disabled={busy} onClick={close}>Cancel</button>
          <button className="btn primary" disabled={busy}>
            {busy ? "Saving…" : enabled ? "Disable authenticator" : setup ? "Verify code" : "Continue"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
