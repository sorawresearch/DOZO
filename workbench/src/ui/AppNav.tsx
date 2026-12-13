// Desktop workspace bar and sidebar, or a phone toolbar with a full menu.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { navRoute, phoneTabs, routeAvailable, routeFromLocation, routeHref, routes, type RouteId } from "../routes";
import { site, workcellConfigured } from "../site";
import { loadSetting, saveSetting } from "../data";
import { contextualGuide } from "../handbookLinks";
import { usePhone } from "./usePhone";
import { Icon } from "./Icon";
import { usePageSearch } from "./PageSearch";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { Mark } from "./Mark";
import { openSettings } from "../settings/SettingsHost";
import { selectWorkspace, signOut, useAuth, useWorkcellAccess } from "../auth";
import { Select } from "./Select";
import { useToast } from "./Toasts";
import { useNotificationSummary } from "../notifications/api";
import "./shell.css";

const listed = routes.map((r) => navRoute(r.id, workcellConfigured));
// Groups follow the research loop in the order routes.ts lists them.
const groups = [...new Set(listed.filter((r) => r.group).map((r) => r.group))];
const workcellGroup = (group: string) => group === "Workcell" || group === "Monitoring";
const sidebarKey = "dozo.sidebar.collapsed";
const brandName = "DOZO by CyPhAI Labs";
const sectionsKey = "dozo.sidebar.foldedGroups";

function NavLink({ id, active, badge }: { id: RouteId; active: boolean; badge?: number }) {
  const r = navRoute(id, workcellConfigured);
  return (
    <a className="nav-link" title={r.label} href={routeHref(id)} aria-current={active ? "page" : undefined}>
      <Icon name={r.icon} size={18} />
      <span className="nav-text">{r.label}</span>
      {!!badge && (
        <span className="nav-count" aria-label={badge + " active"}>
          <i />
          {badge}
        </span>
      )}
    </a>
  );
}

/** The account's notifications, with the unread count. */
function Bell({ active }: { active: boolean }) {
  const n = useNotificationSummary().unread.all;
  const label = n ? `Notifications, ${n} unread` : "Notifications";
  return (
    <a className="icon-btn nav-bell" href={routeHref("notifications")} title={label} aria-label={label} aria-current={active ? "page" : undefined}>
      <Icon name="bell" size={18} />
      {n > 0 && <i aria-hidden="true">{n > 99 ? "99+" : n}</i>}
    </a>
  );
}

function subscribeLocation(change: () => void) {
  window.addEventListener("dozo:studio-location", change);
  window.addEventListener("dozo:dataset-location", change);
  return () => {
    window.removeEventListener("dozo:studio-location", change);
    window.removeEventListener("dozo:dataset-location", change);
  };
}

export function AppNav({
  active: routed,
  footer,
  onFooterVisibility,
  counts = {},
}: {
  active: RouteId | null;
  footer?: ReactNode;
  onFooterVisibility?: (visible: boolean) => void;
  counts?: Partial<Record<RouteId, number>>;
}) {
  const [menu, setMenu] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    // A page that swaps its view removes the control that had focus. Keep the place in the page, not the document.
    const lost = (event: FocusEvent) => {
      const from = event.target;
      if (event.relatedTarget || !(from instanceof Element) || !from.closest("main.app-main")) return;
      requestAnimationFrame(() => {
        if (!from.isConnected && document.activeElement === document.body)
          document.querySelector<HTMLElement>("main.app-main")?.focus({ preventScroll: true });
      });
    };
    document.addEventListener("focusout", lost);
    return () => document.removeEventListener("focusout", lost);
  }, []);
  const query = useSyncExternalStore(subscribeLocation, () => location.search);
  // The Scene editor can open and close World transfer with replaceState while the editor stays mounted.
  const active = routed === "editor" || routed === "transfer" ? routeFromLocation(location.hash, query) : routed;
  const phone = usePhone();
  useEffect(() => {
    onFooterVisibility?.(!phone || menu);
  }, [phone, menu, onFooterVisibility]);
  const [collapsed, setCollapsed] = useState(() => loadSetting<boolean>(sidebarKey, false) === true);
  const [folded, setFolded] = useState(() => {
    const saved = loadSetting<unknown>(sectionsKey, []);
    return groups.filter(group => Array.isArray(saved) && saved.includes(group));
  });
  function toggleGroup(group: string) {
    const next = folded.includes(group) ? folded.filter(g => g !== group) : [...folded, group];
    setFolded(next);
    saveSetting(sectionsKey, next);
  }
  // A bookmark, search result or history traversal should always reveal its destination.
  useLayoutEffect(() => {
    if (!active) return;
    const group = navRoute(active, workcellConfigured).group;
    setFolded(previous => previous.includes(group) ? previous.filter(g => g !== group) : previous);
  }, [active]);
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  function toggleSidebar() {
    setCollapsed(!collapsed);
    saveSetting(sidebarKey, !collapsed);
  }
  const { status, user, workspace, workspaces } = useAuth();
  const mayObserve = useWorkcellAccess();
  const [changing, setChanging] = useState(false);
  const toast = useToast();
  async function change(op:()=>Promise<boolean>) {
    if (changing) return;
    setChanging(true);
    try { if (await op()) setMenu(false); }
    catch(e) { toast({tone:"danger",title:e instanceof Error?e.message:"Account request failed."}); }
    finally { setChanging(false); }
  }
  const workspaceMenu = status === "signed-in" && workspaces.length > 1 && <div className="nav-workspace">
    <Icon name="folder" size={16} />
    <span className="nav-workspace-pick">
      <Select aria-label="Active workspace" value={workspace ?? ""} disabled={changing}
        onValueChange={value => void change(() => selectWorkspace(value))}>
        {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </Select>
    </span>
  </div>;
  // On a short screen the list scrolls; keep the current page in view.
  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      document.querySelector("#workspace-navigation [aria-current=page]")?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [active]);
  useLayoutEffect(() => {
    if (!menu) return;
    if (!phone) { setMenu(false); return; }
    const node = drawer.current!;
    node.showModal();
    const leave = () => setMenu(false);
    window.addEventListener("popstate", leave);
    return () => {
      window.removeEventListener("popstate", leave);
      node.close();
    };
  }, [menu, phone]);
  const signedIn = status === "signed-in";
  // A phone has no avatar: the menu lists the account destinations as labeled rows, in the user menu's order.
  const phoneAccount = (signedIn || status === "open") && <>
    {signedIn && <NavLink id="access" active={active === "access"} />}
    <button type="button" className="nav-link" aria-haspopup="dialog" onClick={() => { setMenu(false); openSettings(); }}>
      <Icon name="sliders" size={18} /><span className="nav-text">Settings</span>
    </button>
    <a className="nav-link" href={contextualGuide(active)} aria-current={active === "handbook" ? "page" : undefined}>
      <Icon name="book" size={18} /><span className="nav-text">User guide</span>
    </a>
    <NavLink id="start" active={active === "start"} />
    {signedIn && <button type="button" className="nav-link" disabled={changing} onClick={() => void change(signOut)}>
      <Icon name="log-out" size={18} /><span className="nav-text">Sign out</span>
      <span className="nav-user mono">{user}</span>
    </button>}
  </>;
  const available = listed.filter(r => {
    if (!routeAvailable(r.id, site.research_components, workcellConfigured)) return false;
    if (r.id === "notifications" || r.id === "access") return signedIn;
    if (signedIn && !workspace) return r.id === "handbook";
    if (r.id === "assistant") return signedIn && !!workspace;
    if (workcellGroup(r.group)) return mayObserve;
    return true;
  });
  const search = usePageSearch(available, active);
  const current = active && navRoute(active, workcellConfigured);
  const phoneSection = active && phoneTabs.includes(active) ? active
    : current?.group ? phoneTabs.find(id => navRoute(id, workcellConfigured).group === current.group) : undefined;
  const link = (r: (typeof listed)[number]) => <NavLink key={r.id} id={r.id} active={active === r.id} badge={counts[r.id]} />;
  const list = (
    <>
      <div className="nav-section"><NavLink id="home" active={active === "home"} /></div>
      {groups.map((group) => {
        const entries = available.filter((r) => r.group === group);
        if (!entries.length) return null;
        const expanded = (!phone && collapsed) || !folded.includes(group);
        return (
          <div className="nav-section" role="group" aria-label={group} key={group}>
            <button type="button" className="nav-heading" aria-expanded={expanded}
              aria-label={group + " section"} onClick={() => toggleGroup(group)}>
              {group}
              <Icon name={expanded ? "down" : "right"} size={13} />
            </button>
            {expanded && entries.map(link)}
          </div>
        );
      })}
    </>
  );
  return (
    <>
      <button type="button" className="skip-link" onClick={() => document.querySelector<HTMLElement>("main.app-main")?.focus()}>
        Skip to content
      </button>
      <aside className={"app-sidebar" + (collapsed ? " is-collapsed" : "")}>
        <div className="sidebar-head">
          <a className="brand wordmark" href={routeHref("home")} aria-label={brandName} title="DOZO: An Open Platform for Physical AI Research">
            <Mark size={28} />
            <span>
              <b>OZO</b>
              <small>by CyPhAI Labs</small>
            </span>
          </a>
          <span className="sidebar-actions">
            <button type="button" className="icon-btn" title={toggleLabel} aria-label={toggleLabel}
              aria-expanded={!collapsed} aria-controls="workspace-navigation" onClick={toggleSidebar}>
              <Icon name={collapsed ? "sidebar-open" : "sidebar-close"} size={16} />
            </button>
          </span>
        </div>
        <nav id="workspace-navigation" className="nav-scroll" aria-label="Workspace">
          {list}
        </nav>
        {footer && <div className="nav-foot">{footer}</div>}
      </aside>

      <header className="workspace-bar">
        {!phone && workspaceMenu}
        <div className="workspace-tools">
          {!phone && search.trigger}
          <span id="desktop-assistant" />
          {signedIn && <Bell active={active === "notifications"} />}
          {(signedIn || status === "open") && !phone && <UserMenu active={active} busy={changing} signOut={() => void change(signOut)} />}
        </div>
      </header>
      <header className="phone-bar">
        <a className="brand wordmark" href={routeHref("home")} aria-label={brandName}>
          <Mark size={26} />
          <span><b>OZO</b></span>
        </a>
        {phone && search.trigger}
        <span id="phone-assistant" />
        {status === "signed-in" && <Bell active={active === "notifications"} />}
        <button className="icon-btn" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(true)}>
          <Icon name="menu" size={20} />
        </button>
      </header>
      {search.dialog}
      <KeyboardShortcuts />
      <nav className="phone-tabs" aria-label="Sections">
        {phoneTabs.map((id) => {
          const r = navRoute(id, workcellConfigured);
          return (
            <a key={id} href={routeHref(id)} aria-current={active === id ? "page" : phoneSection === id ? "location" : undefined}>
              <Icon name={r.icon} size={20} />
              {id === "training" ? "Training" : r.label}
            </a>
          );
        })}
      </nav>
      {phone && menu && (
        <dialog ref={drawer} className="phone-menu" aria-label="All pages" onClose={() => setMenu(false)}
          onClick={e => {
            // Close the menu for a link to the page already shown, which navigates nowhere. On a phone the Hardware
            // status summary is such a link too (ConnectedNav).
            const target = e.target as Element;
            if (target.closest("a")?.href === location.href) setMenu(false);
          }}>
          <div className="phone-menu-head">
            <b>All pages</b>
            <button className="icon-btn" aria-label="Close menu" onClick={() => drawer.current?.close()}>
              <Icon name="close" size={20} />
            </button>
          </div>
          {/* Hardware status first: a phone should not scroll past every page to see it. */}
          {footer}
          {workspaceMenu}
          <nav aria-label="All pages">
            {list}
          </nav>
          <div className="nav-foot">
            {phoneAccount}
          </div>
        </dialog>
      )}
    </>
  );
}

/** The avatar opens the account destinations; Sign out sits apart, last. A disclosure, so each entry keeps its role. */
function UserMenu({ active, busy, signOut }: { active: RouteId | null; busy: boolean; signOut: () => void }) {
  const { status, user, workspace, workspaces } = useAuth();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const signedIn = status === "signed-in";
  const workspaceName = workspaces.find(w => w.id === workspace)?.name;
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    window.addEventListener("popstate", away);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
      window.removeEventListener("popstate", away);
    };
  }, [open]);
  const initials = user?.split(/[ ._@-]+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase();
  const label = "User menu" + (user ? " · " + user : "");
  return <div className="user-menu-root" ref={root} onKeyDown={event => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <button ref={trigger} type="button" className="workspace-account" aria-label={label} title={[user, workspaceName].filter(Boolean).join(" · ") || "User menu"}
      aria-expanded={open} aria-controls="user-menu" onClick={() => setOpen(!open)}>
      {initials || <Icon name="user" size={16} />}
    </button>
    {open && <div className="user-menu" id="user-menu" onClick={event => { if ((event.target as Element).closest("a")) setOpen(false); }}>
      {signedIn && <div className="user-menu-head"><b>{user}</b>{workspaceName && <small>{workspaceName}</small>}</div>}
      {signedIn && <a href={routeHref("access")} aria-current={active === "access" ? "page" : undefined}><Icon name="lock" size={16} />Account & access</a>}
      <button type="button" aria-haspopup="dialog" onClick={() => {
        // Settings returns focus to the avatar when it closes.
        setOpen(false);
        trigger.current?.focus({ preventScroll: true });
        openSettings();
      }}><Icon name="sliders" size={16} />Settings</button>
      <a href={contextualGuide(active)} aria-current={active === "handbook" ? "page" : undefined}><Icon name="book" size={16} />User guide</a>
      <a href={routeHref("start")} aria-current={active === "start" ? "page" : undefined}><Icon name="task" size={16} />Getting started</a>
      {signedIn && <>
        <hr />
        <button type="button" disabled={busy} onClick={signOut}><Icon name="log-out" size={16} />Sign out</button>
      </>}
    </div>}
  </div>;
}

/** One row of the hardware status summary in the sidebar footer. */
export function DeviceLine({ label, value, tone }: { label: string; value: string; tone: "ok" | "bad" | "warn" | "unknown" }) {
  return (
    <span className="device-line">
      <i className={tone} aria-hidden="true" />
      <span>{label}</span>
      <span className="mono">{value}</span>
    </span>
  );
}
