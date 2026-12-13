// The public sign-in screen: the brand, a decorative animated arm and the sign-in form. AuthEntry.tsx renders
// it while the session is signed out. The form posts through `signIn` in auth.ts (POST /api/auth/login); when
// the account has an authenticator the server asks for a second step, and the same form takes the code.
// Sign-in stays usable when the arm model or WebGL is unavailable.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { FactorRequired, signIn } from "./auth";
import { FieldError, Icon, Mark, invalidProps } from "./ui";
import "./login.css";

// The arm illustration. Its renderer (loginArm.ts, with three.js and the model) loads after the form is on
// screen; unmounting aborts the animation and releases the renderer. Hidden from assistive technology.
function LoginScene() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const host = canvas.current!;
    const controller = new AbortController();
    import("./loginArm").then(({ mountArm }) => mountArm(host, controller.signal))
      .catch(() => { /* Sign-in stays available without the model or WebGL. */ });
    return () => controller.abort();
  }, []);
  return (
    <div className="login-scene" aria-hidden="true">
      <canvas ref={canvas} />
    </div>
  );
}

/**
 * The sign-in form with its optional verification step.
 * - `signInRequired`: true when the address asked for a page other than Home, so the help text says that
 *   signing in opens the requested page. AuthEntry restores that page after sign-in.
 * Validation messages sit under their field (`FieldError`, `invalidProps`): the control gets `aria-invalid` and
 * `aria-describedby`, the submit button stays enabled, and focus moves to the field at fault once the request
 * settles. A refused password marks both Account ID and Password, with the message under Password. When the
 * server reports `FactorRequired`, the password fields give way to a code field; the typed credentials stay in
 * state and are sent again with the code. Sets the document title. On success auth.ts publishes the signed-in
 * session and AuthEntry replaces this screen; there is no navigation here.
 */
export function Login({signInRequired}: {signInRequired: boolean}) {
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [shown, setShown] = useState(false);
  const [factor, setFactor] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  // Each message sits under the field it concerns. A refused sign-in concerns both credentials and shows under Password.
  const [error, setError] = useState<{ field: "user" | "password" | "code"; message: string; both?: boolean } | null>(null);
  const form = useRef<HTMLFormElement>(null);
  // After a failed attempt, focus the field the message is about; inputs are disabled while busy, so wait.
  useEffect(() => {
    const name = { user: "username", password: "password", code: "code" }[error?.field ?? "user"];
    if (error && !busy) (form.current?.elements.namedItem(name) as HTMLInputElement | null)?.focus();
  }, [error, busy]);
  useEffect(() => { document.title = "Sign in · DOZO"; }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (factor && !code.trim()) return setError({ field: "code", message: "Enter a code to continue." });
    if (!user.trim()) return setError({ field: "user", message: "Enter your account ID." });
    if (!password) return setError({ field: "password", message: "Enter your password." });
    setBusy(true);
    setError(null);
    try {
      await signIn(user.trim(), password, remember, factor ? code.trim() : undefined);
    } catch (failure) {
      if (failure instanceof FactorRequired) {
        setShown(false);
        setFactor(true);
      } else {
        setError({ field: factor ? "code" : "password", message: (failure as Error).message, both: !factor });
      }
    } finally {
      setBusy(false);
    }
  }

  function backToPassword() {
    setCode("");
    setError(null);
    setFactor(false);
  }
  const message = (field: "user" | "password" | "code") => error?.field === field ? error.message : "";
  // A refused sign-in marks Account ID invalid too and points it at the message under Password.
  const invalid = (field: "user" | "password" | "code", describedBy?: string) =>
    invalidProps("signin-" + error?.field + "-error", !!error && (error.field === field || (!!error.both && field === "user")), describedBy);

  return (
    <main className="login">
      <div className="login-intro">
        <div className="login-brand">
          <div className="brand wordmark" role="img" aria-label="DOZO by CyPhAI Labs">
            <Mark size={32} />
            <span>
              <b>OZO</b>
              <small>by CyPhAI Labs</small>
            </span>
          </div>
        </div>
        <div className="login-copy">
          <h1>An open platform for physical AI research.</h1>
          <p>Capture, simulate, train and deploy from one workbench.</p>
        </div>
        <LoginScene />
      </div>
      <div className="login-side">
        <form ref={form} className="login-form" onSubmit={submit} aria-labelledby="signin-title" aria-describedby="signin-help" noValidate>
          <span className="login-caption">Research workbench</span>
          <div className="login-head">
            <h2 id="signin-title">{factor ? "Verify your sign-in" : "Sign in"}</h2>
            <span id="signin-help">
              {factor
                ? `Password accepted for ${user.trim()}. Enter the six-digit code from your authenticator app or an unused recovery code.`
                : signInRequired ? "Sign in with your lab account to open the requested page." : "Use your lab account to open DOZO."}
            </span>
          </div>
          {factor ? (
            <div className="login-field" key="verification"><label className="field">
              <span>Authenticator or recovery code</span>
              <input className="input mono" autoFocus autoComplete="one-time-code" name="code"
                {...invalid("code", "signin-help")} autoCapitalize="none" spellCheck={false} required
                value={code} onChange={e => { setCode(e.target.value); setError(null); }} />
            </label><FieldError id="signin-code-error">{message("code")}</FieldError></div>
          ) : (
            <>
              <div className="login-field"><label className="field">
                <span>Account ID</span>
                <input
                  className="input"
                  name="username"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  // Only with a mouse or trackpad: on a touch screen, autofocus would raise the keyboard at once.
                  autoFocus={window.matchMedia("(pointer: fine)").matches}
                  value={user}
                  {...invalid("user")}
                  disabled={busy}
                  onChange={(e) => { setUser(e.target.value); setError(null); }}
                />
              </label><FieldError id="signin-user-error">{message("user")}</FieldError></div>
              <div className="login-field"><label className="field">
                <span>Password</span>
                <span className="login-password">
                  <input
                    className="input"
                    type={shown ? "text" : "password"}
                    name="password"
                    autoComplete="current-password"
                    value={password}
                    {...invalid("password")}
                    disabled={busy}
                    onChange={(e) => { setPassword(e.target.value); setError(null); }}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={shown ? "Hide password" : "Show password"}
                    aria-pressed={shown}
                    onClick={() => setShown(!shown)}
                  >
                    <Icon name={shown ? "eye-off" : "eye"} size={18} />
                  </button>
                </span>
              </label><FieldError id="signin-password-error">{message("password")}</FieldError></div>
              <label className="login-remember">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                Keep me signed in on this device
              </label>
            </>
          )}
          <button type="submit" className="btn primary lg" disabled={busy}>
            {busy ? "Signing in…" : factor ? "Verify and sign in" : "Sign in"}
            <Icon name={busy ? "running" : "arrow-right"} size={16} stroke={2} className={busy ? "icon-spin" : undefined} />
          </button>
          {factor && (
            <button type="button" className="text-btn" disabled={busy} onClick={backToPassword}>
              Back to password
            </button>
          )}
        </form>
      </div>
    </main>
  );
}
