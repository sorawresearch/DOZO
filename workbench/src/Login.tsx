// The sign-in page. Source: design/prototype/Login.dc.html.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { FactorRequired, signIn } from "./auth";
import type { Arm } from "./loginArm";
import { draw, newScene, phases, step, view, type Pointer } from "./loginScene";
import { Banner, Icon, Mark } from "./ui";
import "./login.css";

/** Width of the sign-in column; the arm stands in the middle of the space left of it. */

function useScene() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const armCanvas = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<Pointer>({ x: 0, y: 0, inside: false });
  const [hud, setHud] = useState({ phase: 0, can: 1, read: [0, 0, 0] });
  useEffect(() => {
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const scene = newScene();
    let raf = 0, frame = 0, last = performance.now(), size = "", arm: Arm | undefined, closed = false;
    // The arm and cans load after the page. Without WebGL or the models the table stays empty.
    const host = armCanvas.current!;
    import("./loginArm").then((m) => m.createArm(host)).then((loaded) => {
      if (closed) return loaded.dispose();
      arm = loaded;
      size = ""; // Draw again, also when the pose is held for reduced motion.
    }, () => {});
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const c = canvas.current, ctx = c?.getContext("2d");
      if (!c || !ctx || !c.clientWidth || !c.clientHeight) return;
      const W = c.clientWidth, H = c.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
      const resized = size !== `${W}x${H}x${dpr}`;
      if (resized) {
        size = `${W}x${H}x${dpr}`;
        c.width = Math.round(W * dpr);
        c.height = Math.round(H * dpr);
      }
      const v = view(W, H, W / 2), dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      // With reduced motion the arm holds one pose, mid-carry, and redraws only on resize.
      const away = { x: 0, y: 0, inside: false };
      if (still) {
        if (!resized) return;
        if (!scene.time) for (let i = 0; i < 145; i++) step(scene, 1 / 60, away, v);
      } else step(scene, dt, pointer.current, v);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(ctx, v, scene, still ? away : pointer.current);
      arm?.render(v, scene, dpr);
      if (++frame % 6 === 0 || still)
        setHud({ phase: scene.phase, can: scene.held || scene.phase < 3 ? scene.count + 1 : scene.count, read: scene.read });
    };
    raf = requestAnimationFrame(tick);
    return () => {
      closed = true;
      cancelAnimationFrame(raf);
      arm?.dispose();
    };
  }, []);
  // The arm follows the pointer over the scene only, not while it is over the sign-in card.
  const move = (e: React.PointerEvent) => {
    const r = canvas.current?.getBoundingClientRect();
    if (!r) return;
    pointer.current = { x: e.clientX - r.left, y: e.clientY - r.top, inside: !(e.target as Element).closest?.("form") };
  };
  const leave = () => (pointer.current = { ...pointer.current, inside: false });
  return { canvas, armCanvas, hud, move, leave };
}

const signed = (x: number) => (x < 0 ? "−" : "+") + Math.abs(x).toFixed(2);

export function Login({signInRequired}: {signInRequired: boolean}) {
  const { canvas, armCanvas, hud, move, leave } = useScene();
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [shown, setShown] = useState(false);
  const [factor, setFactor] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!user.trim() || !password) return setError("Enter your operator ID and password.");
    if (factor && !code.trim()) return setError("Enter a code to continue.");
    setBusy(true);
    setError("");
    try {
      await signIn(user.trim(), password, remember, factor ? code.trim() : undefined);
    } catch (failure) {
      if (failure instanceof FactorRequired) {
        setShown(false);
        setFactor(true);
      } else {
        setError((failure as Error).message);
      }
    } finally {
      setBusy(false);
    }
  }

  function backToPassword() {
    setCode("");
    setError("");
    setFactor(false);
  }

  return (
    <div className="login" onPointerMove={move} onPointerLeave={leave}>
      <canvas ref={canvas} className="login-scene" aria-hidden="true" />
      <canvas ref={armCanvas} className="login-scene" aria-hidden="true" />
      <div className="login-intro">
        <div className="brand wordmark" role="img" aria-label="DOZO by CyPhAI Labs">
          <Mark size={32} />
          <span>
            <b>OZO</b>
            <small>by CyPhAI Labs</small>
          </span>
        </div>
        <div className="login-copy">
          <h1>An open platform for physical AI research.</h1>
          <p>Capture, simulate, train and deploy on one research host.</p>
          <div className="login-readout mono" aria-hidden="true">
            <span className="login-phase">
              <i />
              {phases[hud.phase]} can {hud.can}
            </span>
            <span>
              tool x {signed(hud.read[0])} · y {hud.read[1].toFixed(2)} · z {signed(hud.read[2])} m
            </span>
            <span>Point at the table. The next can goes there.</span>
          </div>
        </div>
      </div>
      <div className="login-side">
        <form className="login-card" onSubmit={submit} aria-labelledby="signin-title" noValidate>
          <div className="login-head">
            <h2 id="signin-title">{factor ? "Verify your sign-in" : "Sign in"}</h2>
            <span id="signin-help">
              {factor
                ? `Password accepted for ${user.trim()}. Enter the six-digit code from your authenticator app or an unused recovery code.`
                : signInRequired ? "Sign in with your lab account to open the requested page." : "Use your lab account to open DOZO."}
            </span>
          </div>
          {error && <Banner tone="danger" icon="fail">{error}</Banner>}
          {factor ? (
            <label className="field" key="verification">
              <span>Authenticator or recovery code</span>
              <input className="input mono" autoFocus autoComplete="one-time-code" name="code"
                aria-describedby="signin-help" autoCapitalize="none" spellCheck={false} required
                value={code} onChange={e => { setCode(e.target.value); setError(""); }} />
            </label>
          ) : (
            <>
              <label className="field">
                <span>Account ID</span>
                <input
                  className="input"
                  name="username"
                  autoComplete="username"
                  autoFocus
                  value={user}
                  aria-invalid={!!error && !user.trim()}
                  disabled={busy}
                  onChange={(e) => { setUser(e.target.value); setError(""); }}
                />
              </label>
              <label className="field">
                <span>Password</span>
                <span className="login-password">
                  <input
                    className="input"
                    type={shown ? "text" : "password"}
                    name="password"
                    autoComplete="current-password"
                    value={password}
                    aria-invalid={!!error && !password}
                    disabled={busy}
                    onChange={(e) => { setPassword(e.target.value); setError(""); }}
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
              </label>
              <label className="login-remember">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                Keep me signed in on this computer
              </label>
            </>
          )}
          <button type="submit" className="btn primary lg" disabled={busy}>
            <Icon name={busy ? "running" : "arrow-right"} size={16} stroke={2} className={busy ? "icon-spin" : undefined} />
            {busy ? "Signing in…" : factor ? "Verify and sign in" : "Sign in"}
          </button>
          {factor && (
            <button type="button" className="text-btn" disabled={busy} onClick={backToPassword}>
              Back to password
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
