import type { Finding } from '@keepwatch/shared';
import { createContext, type ReactNode, useContext, useEffect, useLayoutEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useApprovals, useApps, useFindings, useHosts, useMonitors, useMuteExpiry, useMutes } from '../api/queries';
import { useAppContext } from '../context/AppContext';
import { findingDrift } from '../lib/findings';
import { hostDisplayName, type IconName } from '../lib/format';
import { pendingApprovals } from '../lib/runFlow';
import { ApprovalRow } from './actions/Approvals';
import { AllFindingsSheet, FindingSheet } from './findings/FindingSheets';
import { Hoot } from './Hoot';
import { Icon } from './Icon';
import { QuickFind } from './QuickFind';
import { Sheet } from './Sheet';

export interface NavItem {
  id: string;
  path: string;
  label: string;
  icon: IconName;
  section?: string;
}
export const NAV_ITEMS: NavItem[] = [
  { id: 'overview', path: '/', label: 'Overview', icon: 'grid' },
  { id: 'apps', path: '/apps', label: 'Apps', icon: 'cube' },
  { id: 'hosts', path: '/hosts', label: 'Hosts', icon: 'server', section: 'Infrastructure' },
  { id: 'services', path: '/services', label: 'Services', icon: 'plug' },
  { id: 'network', path: '/network', label: 'Network', icon: 'route' },
  { id: 'fleet', path: '/fleet', label: 'Fleet map', icon: 'radar' },
  { id: 'backups', path: '/backups', label: 'Backups', icon: 'cloudUp' },
  { id: 'monitors', path: '/monitors', label: 'Monitors', icon: 'pulse', section: 'Observe' },
  { id: 'security', path: '/security', label: 'Security', icon: 'shield' },
  { id: 'logs', path: '/logs', label: 'Logs', icon: 'term' },
  { id: 'actions', path: '/actions', label: 'Actions', icon: 'bolt', section: 'Manage' },
  { id: 'assistant', path: '/assistant', label: 'Assistant', icon: 'eye' },
  { id: 'agents', path: '/agents', label: 'Agents', icon: 'bot' },
  { id: 'settings', path: '/settings', label: 'Settings', icon: 'gear' },
];
const primaryIds = ['overview', 'apps', 'hosts', 'backups'];
const primary = NAV_ITEMS.filter((i) => primaryIds.includes(i.id));
const more = NAV_ITEMS.filter((i) => !primaryIds.includes(i.id));
type Panel = 'more' | 'search' | 'inbox' | Finding | null;
const InboxContext = createContext<(next: 'inbox' | Finding) => void>(() => {});
export function useInbox() {
  return useContext(InboxContext);
}

export function Shell({ title, tabs, children }: { title: ReactNode; tabs?: ReactNode; children: ReactNode }) {
  const { pathname, search } = useLocation();
  const tab = new URLSearchParams(search).get('tab');
  // The app scrolls inside #root. Restore the page heading on navigation
  // without jumping when a sheet is opened or a filter changes.
  const page = `${pathname}?${tab ?? ''}`;
  const hasTabs = Boolean(tabs);
  useLayoutEffect(() => {
    const root = document.getElementById('root');
    if (root && root.dataset.page !== page) {
      root.dataset.page = page;
      root.scrollTo(0, 0);
    }
    if (!hasTabs) return;
    const current = document.querySelector<HTMLElement>('.kw-tabs .seg button.on');
    if (current?.parentElement && current.parentElement.scrollWidth > current.parentElement.clientWidth)
      current.parentElement.scrollLeft =
        current.offsetLeft -
        current.parentElement.offsetLeft -
        (current.parentElement.clientWidth - current.offsetWidth) / 2;
  }, [hasTabs, page]);
  const navigate = useNavigate();
  const { mode, demoSet, toggleDemoSet, toast, dark, setDark } = useAppContext();
  const { data: findings = [] } = useFindings();
  const { data: mutes } = useMutes();
  useMuteExpiry();
  const { data: approvals } = useApprovals();
  const { data: appData } = useApps();
  const { data: checks } = useMonitors();
  const { data: hosts = [] } = useHosts();
  const [panel, setPanel] = useState<Panel>(null);
  const pending = pendingApprovals(approvals);
  const count = findings.length + pending.length;
  const mood = findings.some((f) => f.severity === 'crit') ? 'alert' : pending.length ? 'asking' : 'idle';
  const demoAction = demoSet === 'incident' ? 'Switch to typical' : 'Simulate incident';
  const active = (item: NavItem) => pathname === item.path || pathname.startsWith(`${item.path}/`);
  const badge: Record<string, number | undefined> = {
    overview: count,
    assistant: pending.length,
    apps: appData?.apps.filter((a) => ['crit', 'down'].includes(a.status)).length,
    monitors: checks?.monitors.filter((m) => ['crit', 'down'].includes(m.status)).length,
    security: new Set(findings.filter((f) => f.link?.page === 'security' && f.severity !== 'info').map((f) => f.hostId))
      .size,
  };
  const close = () => setPanel(null);
  const goto = (path: string) => {
    close();
    navigate(path);
  };
  const hostName = (id: string) =>
    hostDisplayName(
      hosts.find((h) => h.id === id),
      id,
    );
  const finding = typeof panel === 'object' ? panel : null;
  const drift = findingDrift(finding, checks?.drifts);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        document.querySelector('.gl-layer') ||
        !(e.target instanceof HTMLElement) ||
        e.target.closest('input,textarea,select,[contenteditable=true]')
      )
        return;
      if ((e.key === '/' && pathname !== '/apps') || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        setPanel('search');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [pathname]);
  function itemButton(i: NavItem) {
    const n = badge[i.id];
    return (
      <button
        key={i.id}
        className="kw-nav"
        type="button"
        onClick={() => goto(i.path)}
        aria-label={i.label}
        aria-current={active(i) ? 'page' : undefined}
        title={i.label}
      >
        <Icon name={i.icon} size={19} />
        <span>{i.label}</span>
        {!!n && <b className="kw-count">{n}</b>}
      </button>
    );
  }
  return (
    <div className="gl orchard" data-kw-scope>
      <nav className="kw-rail" aria-label="Primary navigation">
        <button type="button" className="kw-brand" onClick={() => goto('/')} aria-label="Keepwatch Overview">
          <Hoot mood={mood} size={39} tone={dark ? 'dark' : 'light'} />
          <span>keepwatch</span>
        </button>
        {NAV_ITEMS.map((i) => (
          <div key={i.id}>
            {i.section && <small>{i.section}</small>}
            {itemButton(i)}
          </div>
        ))}
        <button type="button" className="kw-lab" onClick={() => goto('/settings?tab=lab')} aria-label="Lab settings">
          <Icon name={mode === 'demo' ? 'spark' : 'check'} size={18} />
          <span>
            Home lab<small>{mode === 'demo' ? (demoSet === 'incident' ? 'Incident demo' : 'Demo') : 'Live'}</small>
          </span>
          <Icon name="chev" size={15} />
        </button>
      </nav>
      <div className="kw-workspace">
        <header className="kw-bar">
          <button type="button" className="kw-mobile-logo" onClick={() => goto('/')} aria-label="Keepwatch Overview">
            <Hoot mood={mood} size={32} />
          </button>
          <div className="kw-title">{typeof title === 'string' ? <h1>{title}</h1> : title}</div>
          {mode === 'demo' && (
            <button className="kw-utility kw-demo" onClick={toggleDemoSet} type="button">
              {demoAction}
            </button>
          )}
          <button
            type="button"
            onClick={() => setPanel('search')}
            className="kw-utility kw-search"
            aria-label="Find anything"
          >
            <Icon name="search" />
            <span>Find anything</span>
            <kbd>/</kbd>
          </button>
          <button
            type="button"
            onClick={() => setDark(!dark)}
            aria-pressed={dark}
            className="kw-utility kw-theme"
            aria-label="Dark mode"
            title={dark ? 'Light mode' : 'Dark mode'}
          >
            <Icon name={dark ? 'gauge' : 'moon'} size={18} />
          </button>
          <button
            type="button"
            onClick={() => setPanel('inbox')}
            className="kw-utility"
            aria-label={`Needs you, ${count} items`}
          >
            <Icon name="bell" size={18} />
            {!!count && <b className="kw-count">{count}</b>}
          </button>
          <button type="button" onClick={() => goto('/assistant')} className="kw-utility kw-assistant">
            <Hoot mood={mood} size={30} />
            Hoot
          </button>
        </header>
        {tabs && <div className="kw-tabs">{tabs}</div>}
        <main className="gl-main">
          <InboxContext.Provider value={setPanel}>{children}</InboxContext.Provider>
        </main>
      </div>
      <nav className="kw-dock" aria-label="Bottom navigation">
        {primary.map(itemButton)}
        <button
          type="button"
          className="kw-nav"
          onClick={() => setPanel('more')}
          aria-expanded={panel === 'more'}
          aria-label="More pages"
          aria-current={more.some(active) ? 'page' : undefined}
        >
          <Icon name="grid" />
          <span>More</span>
        </button>
      </nav>
      <Sheet open={panel === 'more'} onClose={close} ariaLabel="More pages" className="fit">
        <header className="shead">
          <h2>More pages</h2>
          <button type="button" className="xbtn" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div className="kw-more">{more.map(itemButton)}</div>
        <button type="button" className="btn soft" onClick={() => setDark(!dark)}>
          <Icon name="moon" />
          {dark ? 'Light mode' : 'Dark mode'}
        </button>
        {mode === 'demo' && (
          <button
            type="button"
            className="btn soft"
            onClick={() => {
              toggleDemoSet();
              close();
            }}
          >
            {demoAction}
          </button>
        )}
      </Sheet>
      {panel === 'search' && <QuickFind pages={NAV_ITEMS} onClose={close} onGo={goto} />}
      <AllFindingsSheet
        open={panel === 'inbox'}
        findings={findings}
        hostName={hostName}
        onClose={close}
        drifts={checks?.drifts ?? []}
        muted={mutes?.findings}
        mutes={mutes?.mutes}
        onPick={setPanel}
      >
        {!!pending.length && <h3>Approvals</h3>}
        {pending.map((a) => (
          <ApprovalRow key={a.id} approval={a} close={close} />
        ))}
        {!count && <p>All clear. No findings or approvals.</p>}
      </AllFindingsSheet>
      <FindingSheet finding={finding} drift={drift} hostName={hostName} onClose={close} />
      {toast && (
        <div key={toast.id} className="toast" role="status">
          <Icon name={toast.icon} size={16} />
          <b>{toast.title}</b>
          {toast.subtitle && <small>{toast.subtitle}</small>}
        </div>
      )}
    </div>
  );
}
