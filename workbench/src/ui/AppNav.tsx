// Primary navigation: a sidebar on desktop, a bottom bar with a full menu on phones.
// On a short screen the sidebar is compact: the guide, account, sign-out and settings links become icon
// buttons in its footer beside the device status, and keep their labels as accessible names and tooltips.
// Source: design/prototype/Sidebar.dc.html, Mobile.dc.html and the walkthrough's compact sidebar.
import { useEffect, useState, type ReactNode } from "react";
import { navRoute, phoneTabs, routeAvailable, routeHref, routes, type RouteId } from "../routes";
import { site, workcellConfigured } from "../site";
import { loadSetting, saveSetting } from "../data";
import { contextualGuide } from "../handbookLinks";
import { usePhone } from "./usePhone";
import { Icon } from "./Icon";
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

function NavLink({ id, active, badge }: { id: RouteId; active: boolean; badge?: number }) {
  const r = navRoute(id, workcellConfigured);
  return (
    <a className="nav-link" title={r.label} href={routeHref(id)} aria-current={active ? "page" : undefined}>
      <Icon name={r.icon} size={16} />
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
function Bell({ active, row }: { active: boolean; row?: boolean }) {
  const n = useNotificationSummary().unread.all;
  const label = n ? `Notifications, ${n} unread` : "Notifications";
  return (
    <a className={(row ? "nav-link" : "icon-btn") + " nav-bell"} href={routeHref("notifications")} title={label} aria-label={label} aria-current={active ? "page" : undefined}>
      <Icon name="bell" size={16} />
      {row && <span className="nav-text">Notifications</span>}
      {n > 0 && <i aria-hidden="true">{n > 99 ? "99+" : n}</i>}
    </a>
  );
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
  // Opening or closing World transfer inside the scene editor replaces the address without navigating.
  const [transfer, setTransfer] = useState<{ on: RouteId | null; open: boolean } | null>(null);
  useEffect(() => {
    const change = (event: Event) => setTransfer({ on: routed, open: (event as CustomEvent<boolean>).detail });
    window.addEventListener("dozo:world-transfer", change);
    return () => window.removeEventListener("dozo:world-transfer", change);
  }, [routed]);
  const active = transfer?.on === routed && (routed === "simulation" || routed === "transfer")
    ? (transfer.open ? "transfer" : "simulation") : routed;
  const phone = usePhone();
  useEffect(() => {
    onFooterVisibility?.(!phone || menu);
  }, [phone, menu, onFooterVisibility]);
  const [collapsed, setCollapsed] = useState(() => loadSetting<boolean>(sidebarKey, false) === true);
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
  const workspaceMenu = status === "signed-in" && <div className="nav-workspace">
    <span className="label">Workspace</span>
    {workspaces.length?<span className="nav-workspace-pick" title={workspaces.length===1 ? "You belong to one workspace. An administrator can add you to others." : undefined}>
      <Select aria-label="Active workspace" value={workspace??""} disabled={changing || workspaces.length===1}
      onValueChange={value=>void change(()=>selectWorkspace(value))}>{workspaces.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</Select></span>:<span>Unassigned</span>}
  </div>;
  // On a short screen the list scrolls; keep the current page in view.
  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      document.querySelector("#workspace-navigation [aria-current=page]")?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [active]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [menu]);
  const settings = (
    <button type="button" className="nav-link" title="Settings" aria-haspopup="dialog" onClick={() => { setMenu(false); openSettings(); }}>
      <Icon name="sliders" size={16} /><span className="nav-text">Settings</span>
    </button>
  );
  // The guide and the setup checklist are for anyone using the workbench, signed in or on an open local install.
  const account = (status === "signed-in" || status === "open") && (
    <><NavLink id="start" active={active==="start"}/><a className="nav-link" title="User guide" href={contextualGuide(active)} aria-current={active==="handbook"?"page":undefined}><Icon name="book" size={16}/><span className="nav-text">User guide</span></a>{status === "signed-in" && <><NavLink id="access" active={active==="access"}/><button className="nav-link" disabled={changing} title={"Sign out · " + user} onClick={() => void change(signOut)}>
      <Icon name="log-out" size={16} /><span className="nav-text">Sign out</span>
      <span className="nav-user mono">{user}</span>
    </button></>}</>
  );
  const shown = (r: (typeof listed)[number]) => routeAvailable(r.id, site.research_components, workcellConfigured)
    && (r.id !== "assistant" || (status === "signed-in" && workspace));
  const link = (r: (typeof listed)[number]) => <NavLink key={r.id} id={r.id} active={active === r.id} badge={counts[r.id]} />;
  const list = (
    <>
      <div className="nav-section"><NavLink id="home" active={active === "home"} /></div>
      {groups.filter((group) => mayObserve || !workcellGroup(group)).map((group) => {
        const entries = listed.filter((r) => r.group === group && shown(r));
        if (!entries.length) return null;
        return (
          <div className="nav-section" role="group" aria-label={group} key={group}>
            <span className="nav-heading" aria-hidden="true">{group}</span>
            {entries.map(link)}
          </div>
        );
      })}
    </>
  );
  return (
    <>
      <aside className={"app-sidebar" + (collapsed ? " is-collapsed" : "")}>
        <div className="sidebar-head">
          <a className="brand wordmark" href={routeHref("home")} aria-label="DOZO home" title="DOZO: An Open Platform for Physical AI Research">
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
        {workspaceMenu}
        <nav id="workspace-navigation" className="nav-scroll" aria-label="Workspace">
          {list}
        </nav>
        <div className="nav-foot">
          {footer}
          {account}
          {status === "signed-in" && <Bell row active={active === "notifications"} />}
          {settings}
        </div>
      </aside>

      <header className="phone-bar">
        <a className="brand" href={routeHref("home")} aria-label="DOZO home">
          <Mark size={26} />
          <b>DOZO</b>
        </a>
        <span id="phone-assistant" />
        {status === "signed-in" && <Bell active={active === "notifications"} />}
        <button className="icon-btn" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(true)}>
          <Icon name="menu" size={20} />
        </button>
      </header>
      <nav className="phone-tabs" aria-label="Sections">
        {phoneTabs.map((id) => {
          const r = navRoute(id, workcellConfigured);
          const current = active === id || (id === "training" && (active === "metrics" || active === "jobs" || active === "foundation"));
          return (
            <a key={id} href={routeHref(id)} aria-current={current ? "page" : undefined}>
              <Icon name={r.icon} size={20} />
              {id === "training" ? "Training" : r.label}
            </a>
          );
        })}
      </nav>
      {menu && (
        <div className="phone-menu" role="dialog" aria-modal="true" aria-label="All pages"
          onClick={e => { if ((e.target as Element).closest("a")) setMenu(false); }}>
          <div className="phone-menu-head">
            <b>All pages</b>
            <button className="icon-btn" aria-label="Close menu" onClick={() => setMenu(false)}>
              <Icon name="close" size={20} />
            </button>
          </div>
          {workspaceMenu}
          <nav aria-label="All pages">
            {list}
          </nav>
          <div className="nav-foot">
            {footer}
            {account}
            {settings}
          </div>
        </div>
      )}
    </>
  );
}

/** One row of the device summary in the sidebar footer. */
export function DeviceLine({ label, value, tone }: { label: string; value: string; tone: "ok" | "bad" | "warn" | "unknown" }) {
  return (
    <span className="device-line">
      <i className={tone} aria-hidden="true" />
      <span>{label}</span>
      <span className="mono">{value}</span>
    </span>
  );
}
