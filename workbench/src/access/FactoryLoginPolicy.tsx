import { useEffect, useRef, useState } from "react";
import { Banner } from "../ui";
import { Select } from "../ui/Select";
import { readJson, errorText, unavailableRead } from "./api";

type Policy = { mode: string; revision: string };
const endpoint = "/api/auth/factory-policy";

export function useFactoryLoginPolicy(active: boolean) {
  const [state, setState] = useState<Policy | null>(null);
  const [draft, edit] = useState("");
  const [error, fail] = useState("");
  const [conflict, setConflict] = useState(false);
  const [attempt, retry] = useState(0), [loading, setLoading] = useState(false);
  const completed = useRef<number | null>(null);
  function reload() { retry(n => n + 1); }
  useEffect(() => {
    if (!active) { setLoading(false); return; }
    if (completed.current === attempt) return;
    setLoading(true);
    const ac = new AbortController();
    readJson<Policy>(endpoint, { signal: ac.signal })
      .then((value) => {
        if (!ac.signal.aborted) {
          fail(""); setConflict(false); setState(value);
          edit(value.mode);
        }
      })
      .catch((e) => {
        if (!ac.signal.aborted) { if (unavailableRead(e)) { setState(null); edit(""); } fail(errorText(e)); }
      }).finally(() => { if (!ac.signal.aborted) { completed.current = attempt; setLoading(false); } });
    return () => ac.abort();
  }, [active, attempt]);
  async function save() {
    if (!state || error || loading) throw Error("Load the current sign-in policy before saving.");
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: draft, revision: state.revision }),
    });
    const value = await res.json();
    if (!res.ok) {
      if (res.status === 409) setConflict(true);
      if (unavailableRead(res.status)) { setState(null); edit(""); fail("Sign-in policy unavailable."); }
      throw Error(value.error || "Could not save sign-in policy.");
    }
    setState(value);
    edit(value.mode);
  }
  return { state, draft, edit, loading, dirty: !!state && draft !== state.mode, error, conflict, reload, save };
}

export function FactoryLoginPolicy({
  policy,
  busy,
}: {
  policy: ReturnType<typeof useFactoryLoginPolicy>;
  busy: boolean;
}) {
  return (
    <fieldset className="settings-fields" disabled={busy}>
      <h3>Factory administrator login</h3>
      <p className="label">
        This rule applies to older installations that still use the factory credential. New installations
        require the administrator to set a password on the host console.
      </p>
      {(policy.error || policy.conflict) && (
        <Banner
          tone="warn"
          action={
            <button className="btn sm" onClick={policy.reload}>
              Reload policy
            </button>
          }
        >
          {policy.error || "The policy changed in another session. Reload to edit the current value."}
        </Banner>
      )}
      {policy.state ? (
        <div className="settings-row">
          <label htmlFor="factory-login" className="settings-key">
            Allowed sign-in
          </label>
          <Select
            id="factory-login"
            value={policy.draft}
            onValueChange={policy.edit}
            disabled={policy.conflict || !!policy.error || policy.loading}
          >
            <option value="operator_device">Operator device</option>
            <option value="operator_or_authenticator">Operator device or enrolled authenticator</option>
          </Select>
        </div>
      ) : (
        !policy.error && <p role="status">Loading sign-in policy…</p>
      )}
      {policy.draft === "operator_or_authenticator" && (
        <p className="label">
          On other devices the factory credential requires the admin account’s enrolled authenticator or
          a recovery code.
        </p>
      )}
    </fieldset>
  );
}
