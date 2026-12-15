import type { PackageRisk, ScanTarget, SecurityScan, SecurityView } from '@keepwatch/shared';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import { useHosts, useSecurity, useSecurityScan, useSession } from '../api/queries';
import { Grove } from '../components/Grove';
import { Icon } from '../components/Icon';
import { PagedList } from '../components/PagedList';
import { PageState } from '../components/PageState';
import { Shell } from '../components/Shell';
import { useAppContext } from '../context/AppContext';
import { formatTimeAgo, hostDisplayName } from '../lib/format';
import { coverageWarnings, packageRows } from '../lib/security';
import '../styles/security.css';

const date = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const source = (t: ScanTarget) => [t.label, t.containers?.join(', ')].filter(Boolean).join(' · ');

function RiskRow({ target, risk }: { target: ScanTarget; risk: PackageRisk }) {
  const { name, severity, installed, fixed, advisories } = risk;
  const [open, setOpen] = useState(false);
  return (
    <details className="kw-risk" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className={`kw-severity risk-${severity}`}>{severity.toLowerCase()}</span>
        <span>
          <b>{name}</b>
          {risk.changed && !target.error && <small className="kw-pressure">{risk.changed.length} new or changed</small>}
          <small className="kw-muted">
            {target.containers?.length && target.containers.length > 2
              ? `${target.label} · ${target.containers.length} containers`
              : source(target)}
            {target.error && ' · Previous scan'}
          </small>
        </span>
        <span>
          {installed}
          <small className="kw-muted">{fixed ? `Fixed in ${fixed}` : 'No fix listed'}</small>
        </span>
        <span className="kw-inline">
          {advisories.length} {advisories.length === 1 ? 'advisory' : 'advisories'}
          <Icon name="chev" size={14} />
        </span>
      </summary>
      {open && (
        <div className="kw-advisories">
          <p>
            {target.kind === 'image'
              ? 'Review the base image or application release, then rebuild or replace the container.'
              : target.kind === 'app'
                ? 'Check the dependency in the application lockfile and redeploy after updating.'
                : 'Check the distribution’s update candidate and advisory before applying a fix.'}
          </p>
          {!!target.containers?.length && <p>Running in {target.containers.join(', ')}</p>}
          {[...advisories, ...(risk.references ?? [])].map((id) => {
            const href = /^CVE-\d{4}-\d+$/.test(id)
              ? `https://www.cve.org/CVERecord?id=${id}`
              : /^AVG-\d+$/.test(id)
                ? `https://security.archlinux.org/${id}`
                : undefined;
            const label = `${id}${risk.changed?.includes(id) && !target.error ? ' (new)' : ''}`;
            return href ? (
              <a key={id} href={href} target="_blank" rel="noopener noreferrer">
                {label}
              </a>
            ) : (
              <span key={id}>{label}</span>
            );
          })}
        </div>
      )}
    </details>
  );
}

function AdvisoryList({ scan }: { scan: SecurityScan }) {
  const rows = useMemo(() => packageRows(scan), [scan]);
  const [kind, setKind] = useState('');
  const [fixable, setFixable] = useState(false);
  const [changed, setChanged] = useState(false);
  const scoped = kind ? rows.filter(({ target }) => target.kind === kind) : rows;
  const recent = scoped.filter(({ risk, target }) => !target.error && risk.changed?.length);
  const selected = changed ? recent : scoped;
  const fixes = selected.filter(({ risk }) => risk.fixed);
  const critical = new Set(selected.flatMap(({ risk }) => (risk.severity === 'CRITICAL' ? risk.advisories : [])));
  const fixableCritical = new Set(fixes.flatMap(({ risk }) => (risk.severity === 'CRITICAL' ? risk.advisories : [])));
  if (!rows.length)
    return (
      <p>
        {scan.targets.some((t) => t.error)
          ? 'No advisory results for the missing checks.'
          : 'No known advisories found in the packages checked.'}
      </p>
    );
  return (
    <>
      <div className="kw-inline kw-security-filters">
        <select
          className="kw-utility"
          aria-label="Filter by package source"
          value={kind}
          onChange={(event) => {
            setKind(event.target.value);
            setChanged(false);
          }}
        >
          <option value="">All sources</option>
          <option value="host">Host packages</option>
          {scan.targets.some((t) => t.kind === 'app') && <option value="app">Applications</option>}
          {scan.targets.some((t) => t.kind === 'image') && <option value="image">Docker images</option>}
        </select>
        {critical.size > 0 && (
          <span>
            <b className="kw-security-critical">
              {critical.size.toLocaleString()} critical {critical.size === 1 ? 'advisory' : 'advisories'}
            </b>{' '}
            · {fixableCritical.size.toLocaleString()} with a published fix
          </span>
        )}
        <label className="kw-inline">
          <input type="checkbox" checked={fixable} onChange={(event) => setFixable(event.currentTarget.checked)} />
          Fixes only ({fixes.length})
        </label>
        {!!recent.length && (
          <label className="kw-inline">
            <input type="checkbox" checked={changed} onChange={(event) => setChanged(event.currentTarget.checked)} />
            New or changed since last scan ({recent.length})
          </label>
        )}
      </div>
      {!scoped.length ? (
        <p>No advisory results for this source. See Coverage for completed checks.</p>
      ) : fixable && !fixes.length ? (
        <p>No fixes listed for these packages.</p>
      ) : (
        <PagedList
          key={`${kind}-${fixable}-${changed}`}
          label="package risks"
          size={12}
          items={fixable ? fixes : selected}
          search={{
            placeholder: 'Package, CVE, image or container',
            text: ({ target, risk }) =>
              [
                source(target),
                risk.name,
                risk.severity,
                risk.installed,
                risk.fixed,
                ...risk.advisories,
                ...(risk.references ?? []),
              ].join(' '),
          }}
        >
          {(page) =>
            page.map(({ target, risk }) => (
              <RiskRow
                key={JSON.stringify([target.kind, target.id, risk.name, risk.severity, risk.installed, risk.fixed])}
                target={target}
                risk={risk}
              />
            ))
          }
        </PagedList>
      )}
    </>
  );
}

function Report({ scan, name, running }: { scan: SecurityScan; name: string; running: boolean }) {
  const [tab, setTab] = useState('Advisories');
  const warnings = coverageWarnings(scan);
  const checked = scan.targets.filter((t) => !t.error);
  const packages = checked.reduce((sum, t) => sum + t.packages, 0);
  const images = scan.targets.filter((t) => t.kind === 'image');
  const containers = images.reduce((count, image) => count + (image.containers?.length ?? 0), 0);
  const covered = images.reduce((count, image) => count + (image.error ? 0 : (image.containers?.length ?? 0)), 0);
  const versions = [scan.os, scan.kernel && `Linux ${scan.kernel}`, scan.docker && `Docker ${scan.docker}`];
  const urgent = scan.targets.some((t) => t.risks.some((r) => r.severity === 'CRITICAL'));
  const attention =
    warnings.length || scan.reboot || scan.updates.some((u) => u.security) || scan.targets.some((t) => t.risks.length);
  return (
    <div className="kw-stack">
      <section className="kw-panel kw-security-report">
        <div className="kw-scan-intro">
          <Grove mood={running ? 'scanning' : urgent ? 'alert' : attention ? 'concerned' : 'idle'} />
          <div>
            <b className="kw-inline">
              <Icon name="shield" size={16} />
              Daily security scan
            </b>
            <h2>{name}</h2>
            <div className="kw-scan-versions">
              {versions.filter(Boolean).map((v) => (
                <span key={v}>{v}</span>
              ))}
            </div>
            {scan.bootKernel && scan.bootKernel !== scan.kernel && (
              <div>Installed kernel in /boot · {scan.bootKernel}</div>
            )}
          </div>
        </div>
        <div>
          {packages.toLocaleString()} package records · {checked.length} of {scan.targets.length} checks complete
          {containers > 0 && ` · Images checked for ${covered} of ${containers} containers`}
        </div>
        <small className="kw-muted">
          Last attempt {date(scan.attemptedAt)}
          {scan.databaseAt && ` · Advisory data from ${date(scan.databaseAt)}`}
        </small>
        {scan.reboot && (
          <div className="kw-note t-warn">
            <Icon name="sync" />
            Reboot required to finish applying updates.
          </div>
        )}
        {!!warnings.length && (
          <div className="kw-note t-warn">
            <Icon name="alert" />
            <div>
              {warnings.slice(0, 3).map((w) => (
                <div key={w}>{w}</div>
              ))}
              {warnings.length > 3 && (
                <button className="kw-text" type="button" onClick={() => setTab('Coverage')}>
                  Review all checks
                </button>
              )}
            </div>
          </div>
        )}
      </section>
      <section className="kw-panel">
        <div className="kw-heading">
          <div className="kw-mode">
            {['Advisories', 'Updates', 'Coverage'].map((label) => (
              <button key={label} type="button" aria-pressed={tab === label} onClick={() => setTab(label)}>
                {label}
                {label === 'Updates' && ` (${scan.updates.length})`}
              </button>
            ))}
          </div>
        </div>
        {tab === 'Advisories' && <AdvisoryList key={scan.attemptedAt} scan={scan} />}
        {tab === 'Updates' && (
          <>
            <p className="kw-muted">
              {scan.packageManager === 'pacman'
                ? scan.updatesAt
                  ? `Pacman updates checked ${date(scan.updatesAt)}. Fixes for Arch advisories appear first.`
                  : 'No pacman results available.'
                : scan.updatesAt
                  ? `APT candidates checked ${date(scan.updatesAt)}. Security repository updates appear first.`
                  : 'No APT results available.'}
            </p>
            {scan.updatesAt && !scan.updates.length && <p>No upgrades listed in the local package index.</p>}
            <PagedList
              items={scan.updates}
              size={14}
              label="updates"
              search={{ placeholder: 'Package or version', text: (u) => [u.name, u.installed, u.candidate].join(' ') }}
            >
              {(page) =>
                page.map((u) => (
                  <div className="kw-security-line" key={u.name + u.installed}>
                    <b>
                      {u.name}
                      {u.security && <small className="kw-pressure">Security update</small>}
                    </b>
                    <span>
                      {u.installed} → {u.candidate}
                    </span>
                  </div>
                ))
              }
            </PagedList>
          </>
        )}
        {tab === 'Coverage' && (
          <>
            <p className="kw-muted">
              The host check reads installed packages. Application checks include development dependencies. Docker
              checks cover local images of running containers. Mounted data and changes made inside containers may be
              missed.
            </p>
            {scan.targets.map((t) => (
              <div className="kw-security-line" key={t.kind + t.id}>
                <span>
                  <b>{t.label}</b>
                  <small className="kw-muted">{t.containers?.join(', ')}</small>
                </span>
                <span>
                  {t.error || `${t.packages.toLocaleString()} package records`}
                  {t.eol && ' · End of support'}
                  {t.checkedAt && <small className="kw-muted">Last checked {date(t.checkedAt)}</small>}
                </span>
              </div>
            ))}
          </>
        )}
      </section>
    </div>
  );
}

function Results({ view }: { view: SecurityView }) {
  const { data: hosts = [] } = useHosts();
  const [params, setParams] = useSearchParams();
  const selected = view.hosts.find((h) => h.hostId === params.get('host')) ?? view.hosts[0];
  const name = (id: string) =>
    hostDisplayName(
      hosts.find((h) => h.id === id),
      id,
    );
  const unscanned = hosts.filter((h) => !view.hosts.some((s) => s.hostId === h.id));
  return (
    <div className="kw-security">
      <section className="kw-panel kw-scan-hosts">
        <div className="kw-heading">
          <h2>Hosts</h2>
          <Icon name="shield" size={20} />
        </div>
        {view.hosts.map(({ hostId, scan }) => {
          const critical = scan?.targets.some((t) => t.risks.some((r) => r.severity === 'CRITICAL'));
          const partial = scan && coverageWarnings(scan).length;
          return (
            <button
              key={hostId}
              type="button"
              aria-pressed={hostId === selected?.hostId}
              onClick={() => setParams({ host: hostId })}
            >
              <span>
                <b>{name(hostId)}</b>
                <small className="kw-muted">
                  {scan
                    ? [critical && 'Critical', partial ? 'Check coverage' : null, formatTimeAgo(scan.attemptedAt)]
                        .filter(Boolean)
                        .join(' · ')
                    : 'Waiting for first scan'}
                </small>
              </span>
              <Icon name="chev" size={16} />
            </button>
          );
        })}
        {!!unscanned.length && (
          <details>
            <summary>{unscanned.length} outside scan scope</summary>
            {unscanned.map((h) => (
              <small key={h.id}>{hostDisplayName(h)}</small>
            ))}
          </details>
        )}
      </section>
      {selected?.scan ? (
        <Report name={name(selected.hostId)} scan={selected.scan} running={view.running} key={selected.hostId} />
      ) : (
        <section className="kw-panel">
          {view.running ? 'Checking installed packages and running images…' : 'Waiting for the first daily scan.'}
        </section>
      )}
    </div>
  );
}

export function SecurityPage() {
  const { data, isLoading } = useSecurity();
  const session = useSession();
  const scan = useSecurityScan();
  const { mode, showToast } = useAppContext();
  const running = data?.running || scan.isPending;
  return (
    <Shell
      title="Security"
      tabs={
        data?.enabled && (
          <div className="kw-meta kw-scan-schedule">
            <small className="kw-muted">
              {running
                ? 'Checking packages…'
                : data.nextRunAt
                  ? `Next scan ${date(data.nextRunAt)}`
                  : 'Daily security scan'}
            </small>
            {(session.data?.configured || mode === 'demo') && (
              <button
                type="button"
                className="btn soft sm"
                disabled={running}
                onClick={() =>
                  scan.mutate(undefined, {
                    onSuccess: ({ started }) =>
                      showToast(
                        'shield',
                        mode === 'demo'
                          ? 'Demo scan simulated'
                          : started
                            ? 'Security scan started'
                            : 'Scan unavailable',
                      ),
                    onError: (error) =>
                      showToast('alert', (error instanceof ApiError && error.detail) || 'Could not start scan'),
                  })
                }
              >
                <Icon name="sync" size={15} />
                {running ? 'Scanning…' : 'Scan now'}
              </button>
            )}
          </div>
        )
      }
    >
      {!data ? (
        <PageState loading={isLoading} label="security scans" />
      ) : data.enabled ? (
        <Results view={data} />
      ) : (
        <section className="kw-panel kw-stack">
          <h2>Daily security scans are off</h2>
          <p>
            Check Linux packages, application dependencies and running Docker images for known vulnerabilities and
            published fixes.
          </p>
          <p>
            Install Trivy on each Linux host. On Arch, install <code>arch-audit</code> and <code>pacman-contrib</code>{' '}
            instead, and Trivy only to check apps or images. Add the host under <code>collectors.security.hosts</code>{' '}
            in <code>keepwatch.yaml</code> and enable the collector. Restart Keepwatch to run the first check.
          </p>
          <p className="kw-muted">
            Keepwatch reports known advisories, APT or pacman upgrades and pending reboots. Updates stay manual.
          </p>
        </section>
      )}
    </Shell>
  );
}
