import type { App, FleetDevice, FleetInventory, InventoryState, ServiceSummary } from '@keepwatch/shared';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';
import { impact, type Machine } from '../../lib/fleet';
import { documentOf, randomId } from '../../lib/inventory';
import { Icon } from '../Icon';
import {
  changeLocation,
  clearOverrides,
  locationOptions,
  pathParts,
  removeDevice,
  under,
  upsert,
  withAnchors,
} from './edits';
import './inspector.css';

export type Target = { type: 'device' | 'app' | 'location' | 'link'; id: string; host?: string };
interface Props {
  planning?: boolean;
  target: Target;
  state: InventoryState;
  list: Machine[];
  services: ServiceSummary[];
  apps: App[];
  save: (next: FleetInventory, message: string) => Promise<boolean>;
  open: (target: Target) => void;
  close: () => void;
}
const nouns = { device: 'Device', app: 'Application', location: 'Location', link: 'Connection' };
const kinds = ['host', 'switch', 'router', 'cloud', 'storage', 'device'];
const glyphs = [
  'server',
  'router',
  'route',
  'nas',
  'code',
  'cloud',
  'home',
  'camera',
  'lock',
  'play',
  'plug',
  'bell',
  'disk',
  'cube',
  'globe',
  'clock',
  'bolt',
  'game',
  'bot',
  'door',
] as const;
function Field({
  name,
  label,
  value,
  hint,
  required,
  list,
}: {
  name: string;
  label: string;
  value?: string;
  hint?: string;
  required?: boolean;
  list?: string;
}) {
  return (
    <label>
      {label}
      <input
        name={name}
        defaultValue={value}
        placeholder={hint}
        required={required}
        maxLength={name === 'url' || name === 'location' || name === 'futureLocation' ? undefined : 180}
        list={list}
      />
    </label>
  );
}
function Check({
  name,
  label,
  value = 'yes',
  checked = false,
}: {
  name: string;
  label: string;
  value?: string;
  checked?: boolean;
}) {
  return (
    <label className="ki-check">
      <input type="checkbox" name={name} value={value} defaultChecked={checked} />
      {label}
    </label>
  );
}
function Note({ name = 'note', value }: { name?: string; value?: string }) {
  return (
    <label>
      Notes
      <textarea rows={2} maxLength={800} name={name} defaultValue={value} />
    </label>
  );
}
function DeviceSelect({
  name,
  label,
  items,
  value,
  required,
  omit,
  blank = 'None',
}: {
  name: string;
  label: string;
  items: Map<string, string>;
  value?: string;
  required?: boolean;
  omit?: string;
  blank?: string;
}) {
  return (
    <label>
      {label}
      <select name={name} defaultValue={value ?? ''} required={required}>
        <option value="">{blank}</option>
        {value && !items.has(value) && <option value={value}>{value}</option>}
        {[...items]
          .filter(([id]) => id !== omit)
          .map(([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
      </select>
    </label>
  );
}
function ServiceList({ services, names }: { services: ServiceSummary[]; names?: Record<string, string> }) {
  return (
    <>
      {services.map((s) => (
        <details key={s.id} className="ki-sub">
          <summary>
            {names?.[s.id] || s.name} <small>{s.state}</small>
          </summary>
          <Field label="Service display name" name={`alias:${s.id}`} value={names?.[s.id]} hint={s.name} />
          <p>
            {[
              s.source,
              s.name,
              s.composeProject,
              s.composeService,
              s.image,
              s.ports.map((p) => `${p.port}/${p.protocol}`).join(' · '),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </details>
      ))}
    </>
  );
}
function uid() {
  return randomId();
}
export function Inspector(props: Props) {
  return <Editor key={JSON.stringify(props.target)} {...props} />;
}
function Editor({ planning, target, state, list, services, apps, save, open, close }: Props) {
  const { type, id } = target;
  const d = type === 'device' ? state.devices.find((x) => x.id === id) : undefined;
  const host = type === 'device' ? list.find((x) => x.id === id) : undefined;
  const a = type === 'app' ? state.applications.find((x) => x.id === id) : undefined;
  const group = type === 'app' ? list.flatMap((m) => m.groups).find((x) => x.id === id) : undefined;
  const link = type === 'link' ? state.links?.find((x) => x.id === id) : undefined;
  const [revision] = useState(state.revision);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [hostId, setHostId] = useState(a?.host ?? group?.host ?? target.host ?? '');
  const [project, setProject] = useState(a?.project ?? group?.project ?? '');
  const [plannedOnly, setPlannedOnly] = useState(d?.planned ?? (!!planning && !id));
  const stale = revision !== state.revision;
  const devices = new Map(state.devices.map((x) => [x.id, x.name ?? x.id]));
  for (const m of list) devices.set(m.id, m.label);
  const currentPath = pathParts(id);
  const observations =
    type === 'device' ? state.observations.filter((o) => o.id === id || d?.sources?.includes(o.id)) : [];
  const auto = observations[0];
  const title =
    d?.name ??
    host?.label ??
    a?.name ??
    group?.name ??
    link?.label ??
    (type === 'location' ? currentPath.at(-1) : undefined) ??
    (id || `New ${nouns[type].toLowerCase()}`);
  const userStored = !!(d || a || link || (type === 'location' && id));
  const existing = documentOf(state);
  const navigate = (next?: Target) => {
    if (next) open(next);
    else close();
  };
  async function commit(action: 'save' | 'remove' | 'clear', form?: FormData) {
    if (busy || stale || !state.editable) return;
    if (
      action !== 'save' &&
      !window.confirm(
        action === 'clear'
          ? 'Clear name, type, icon, owner, connection and notes? Keep location, plans and source associations.'
          : `Remove “${title}” from the inventory? Discovery can still report it.`,
      )
    )
      return;
    const field = (key: string) => form?.get(key)?.toString().trim() || undefined;
    const multiple = (key: string) => form?.getAll(key).map(String) ?? [];
    const flag = (key: string) => form?.has(key) || undefined;
    const split = (key: string) =>
      field(key)
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean) ?? [];
    const itemId = id || field('id') || uid();
    let next = existing;
    let description = title;
    try {
      setError('');
      if (type === 'location') {
        const path = pathParts(field('location') ?? '');
        if (action === 'save' && !path.length) throw Error('Enter a path.');
        next = changeLocation(existing, currentPath, action === 'remove' ? [] : path);
        description = path.join(' / ') || title;
      } else if (type === 'link') {
        if (action === 'remove') next = { ...existing, links: existing.links?.filter((l) => l.id !== id) };
        else {
          const from = field('from'),
            to = field('to'),
            label = field('label');
          if (!from || !to || !label || from === to)
            throw Error('Choose two different devices and name their connection.');
          next = withAnchors(
            {
              ...existing,
              links: upsert(existing.links ?? [], { id: itemId, from, to, label, planned: flag('planned') }),
            },
            [from, to],
          );
          description = label;
        }
      } else if (type === 'device') {
        if (action === 'remove') next = removeDevice(existing, id);
        else if (action === 'clear' && d) next = { ...existing, devices: upsert(existing.devices, clearOverrides(d)) };
        else {
          if (!id && devices.has(itemId)) throw Error('This identifier belongs to another device.');
          const plan = {
            name: field('futureName'),
            location: field('futureLocation') ? pathParts(field('futureLocation') ?? '') : undefined,
            via: field('futureVia'),
            medium: field('futureMedium'),
            note: field('futureNote'),
          };
          const name = field('name');
          if (!id && !name) throw Error('Enter a device name.');
          const sources = multiple('source');
          const device: FleetDevice = {
            ...d,
            id: itemId,
            name,
            location: pathParts(field('location') ?? ''),
            kind: field('kind') as FleetDevice['kind'],
            owner: field('owner'),
            icon: field('icon'),
            via: field('via'),
            medium: field('medium'),
            note: field('note'),
            sources: sources.length ? sources : undefined,
            planned: flag('planned'),
            plan: !plannedOnly && Object.values(plan).some(Boolean) ? plan : undefined,
            pinned: flag('unpin') ? undefined : d?.pinned,
          };
          next = withAnchors(
            {
              ...existing,
              devices: upsert(existing.devices, device),
              ignored: existing.ignored?.filter((x) => !sources.includes(x)),
            },
            [device.via, device.plan?.via],
          );
          description = name ?? title;
        }
      } else {
        if (action === 'remove') {
          if (existing.applications.some((x) => x.dependsOn.includes(id)))
            throw Error('Remove dependencies on this application first.');
          next = { ...existing, applications: existing.applications.filter((x) => x.id !== id) };
        } else {
          const name = field('name');
          if (!name || !hostId) throw Error('Choose a host and name the application.');
          if (!id && existing.applications.some((x) => x.id === itemId))
            throw Error('This application ID is already in use.');
          const members = multiple('service');
          const excluded = multiple('exclude');
          const picked = [...new Set([...members, ...split('extra')])];
          if (picked.some((s) => excluded.includes(s))) throw Error('A service cannot be included and excluded.');
          const application = {
            ...a,
            id: itemId,
            name,
            host: hostId,
            moveTo: field('moveTo'),
            services: picked,
            exclude: excluded.length ? excluded : undefined,
            dependsOn: multiple('dependency'),
            project: field('project'),
            appId: field('appId'),
            url: field('url'),
            note: field('note'),
            planned: flag('planned'),
            development: flag('development'),
          };
          if (application.moveTo === hostId) throw Error('Choose another destination for the move.');
          next = withAnchors({ ...existing, applications: upsert(existing.applications, application) }, [
            hostId,
            application.moveTo,
          ]);
          description = name;
        }
      }
      if (form) {
        const aliases = new Map(Object.entries(state.serviceNames ?? {}));
        for (const [key, value] of form.entries()) {
          if (!key.startsWith('alias:')) continue;
          const serviceId = key.slice(6);
          const alias = String(value).trim();
          if (alias) aliases.set(serviceId, alias);
          else aliases.delete(serviceId);
        }
        next.serviceNames = aliases.size ? Object.fromEntries(aliases) : undefined;
      }
      setBusy(true);
      const verb = action === 'remove' ? 'Remove' : action === 'clear' ? 'Reset' : id ? 'Update' : 'Create';
      if (!(await save(next, `${verb} ${nouns[type].toLowerCase()} · ${description}`.slice(0, 150))))
        setError('Unable to save. Check the fields and inventory revision.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save changes.');
    } finally {
      setBusy(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void commit('save', new FormData(e.currentTarget));
  }
  const liveServices = services.filter((s) => s.hostId === hostId);
  const serviceNames = [
    ...new Set([...liveServices.map((s) => s.name), ...(a?.services ?? []), ...(a?.exclude ?? [])]),
  ].sort();
  const sources = new Map(state.observations.map((o) => [o.id, o]));
  const choices = [...new Set([...(d?.sources ?? []), ...sources.keys()])].filter(
    (key) =>
      key !== id &&
      !state.devices.some((other) => other.id === key || (other.id !== id && other.sources?.includes(key))),
  );
  const currentHost = host?.live;
  const affected = group ? impact(list, group.id) : [];
  const appUrl = a?.url ?? group?.check?.urls.find((u) => /^https?:\/\//i.test(u.url))?.url;
  const metrics = currentHost
    ? [
        currentHost.cpuPct != null ? `CPU ${Math.round(currentHost.cpuPct)}%` : null,
        currentHost.memory?.total
          ? `RAM ${Math.round((currentHost.memory.used / currentHost.memory.total) * 100)}%`
          : null,
        currentHost.disk?.total ? `Disk ${Math.round((currentHost.disk.used / currentHost.disk.total) * 100)}%` : null,
      ].filter(Boolean)
    : [];
  return (
    <form
      className="ki"
      data-dirty={dirty}
      onSubmit={submit}
      onChange={() => setDirty(true)}
      aria-label={`${nouns[type]} inspector`}
    >
      <header>
        <div>
          <span>
            {nouns[type]} · {userStored ? 'Inventory' : id ? 'Discovered' : 'Create'}
          </span>
          <h2>{title}</h2>
        </div>
        <button type="button" aria-label="Close inspector" onClick={() => navigate()}>
          <Icon name="x" />
        </button>
      </header>
      <div className="ki-scroll">
        {appUrl && (
          <a className="fm-link" href={appUrl} target="_blank" rel="noreferrer">
            Open application ↗
          </a>
        )}
        {type === 'app' && a && (
          <Link className="fm-link" to={`/applications/${encodeURIComponent(a.id)}`}>
            Code and deployments
          </Link>
        )}
        {group?.check && (
          <div className="ki-reading">
            <b>
              {group.check.source} · {group.check.name}
            </b>
            <p>
              {group.check.status} · {group.check.group}
            </p>
          </div>
        )}
        {id && type !== 'location' && <code>{id}</code>}
        {currentHost && (
          <div className="ki-reading">
            <b>
              {currentHost.status} · {currentHost.name}
            </b>
            <p>{[currentHost.ip, currentHost.os, currentHost.model, currentHost.reason].filter(Boolean).join(' · ')}</p>
            {metrics.length > 0 && <p>{metrics.join(' · ')}</p>}
            {currentHost.interfaces?.length ? (
              <details>
                <summary>Interfaces ({currentHost.interfaces.length})</summary>
                {currentHost.interfaces.map((i) => (
                  <p key={i.ip + i.name}>
                    {i.name} · {i.ip} {i.mac}
                  </p>
                ))}
              </details>
            ) : null}
            <Link to={`/hosts/${encodeURIComponent(currentHost.id)}`}>Open host →</Link>
          </div>
        )}
        {observations.map((o) => (
          <div className="ki-reading" key={o.id}>
            <b>
              {o.source} · {o.name || o.id}
            </b>
            <p>{[o.model, o.ip, o.mac, o.medium].filter(Boolean).join(' · ')}</p>
            {o.via && <p>Connected via {devices.get(o.via) ?? o.via}</p>}
            <small>Seen {new Date(o.seen).toLocaleString()}</small>
            {o.wyze && (
              <div>
                <b>Wyze · {o.wyze.name ?? o.wyze.product ?? 'Device'}</b>
                <p>
                  {[
                    o.wyze.model,
                    o.wyze.status,
                    o.wyze.firmware && `Firmware ${o.wyze.firmware}`,
                    ...(o.wyze.groups ?? []),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <small>Synced {new Date(o.wyze.seen).toLocaleString()}</small>
              </div>
            )}
          </div>
        ))}
        <fieldset disabled={!state.editable || stale || busy}>
          {!id && (type === 'device' || type === 'app') && (
            <Field name="id" label="Identifier" hint="Generated if blank" />
          )}
          {type === 'location' && (
            <>
              <Field
                label="Location path"
                name="location"
                value={currentPath.join(' / ')}
                hint="Home / Upstairs / Studio"
                required
              />
              <p>
                Separate levels with a slash. Renaming moves every device and nested location, including future
                placements.
              </p>
              {id &&
                state.devices
                  .filter((x) => under(x.location, currentPath))
                  .map((x) => (
                    <button
                      className="ki-jump"
                      type="button"
                      key={x.id}
                      onClick={() => navigate({ type: 'device', id: x.id })}
                    >
                      {devices.get(x.id)}
                      <Icon name="chev" size={14} />
                    </button>
                  ))}
            </>
          )}
          {type === 'link' && (
            <>
              <DeviceSelect
                name="from"
                label="From"
                items={devices}
                value={link?.from}
                blank="Select device"
                required
              />
              <DeviceSelect name="to" label="To" items={devices} value={link?.to} blank="Select device" required />
              <Field name="label" label="Connection label" value={link?.label} hint="Backup, VPN, Ethernet…" required />
              <Check name="planned" label="Planned connection" checked={link?.planned ?? (planning && !id)} />
            </>
          )}
          {type === 'device' && (
            <>
              <details open={planning || !!d?.plan || d?.planned}>
                <summary>Planning</summary>
                {planning && id && <p>Save future changes here. The fields below this section edit current details.</p>}
                <label className="ki-check">
                  <input
                    type="checkbox"
                    name="planned"
                    checked={plannedOnly}
                    onChange={(e) => setPlannedOnly(e.target.checked)}
                  />
                  Only show in Planned
                </label>
                {!plannedOnly && (
                  <>
                    <p>Leave fields blank to inherit the current values.</p>
                    <Field name="futureName" label="Future name" value={d?.plan?.name} />
                    <Field
                      name="futureLocation"
                      label="Future location"
                      list="ki-places"
                      value={d?.plan?.location?.join(' / ')}
                    />
                    <DeviceSelect
                      name="futureVia"
                      label="Future uplink"
                      items={devices}
                      value={d?.plan?.via}
                      omit={id}
                      blank="Unchanged"
                    />
                    <Field name="futureMedium" label="Future connection" value={d?.plan?.medium} list="ki-media" />
                    <Note name="futureNote" value={d?.plan?.note} />
                  </>
                )}
              </details>
              <Field
                name="name"
                label="Display name"
                value={d?.name}
                hint={currentHost?.name ?? auto?.name ?? id}
                required={!id}
              />
              <div className="ki-pair">
                <label>
                  Kind
                  <select name="kind" defaultValue={d?.kind ?? 'host'}>
                    {kinds.map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Icon
                  <select name="icon" defaultValue={d?.icon ?? ''}>
                    <option value="">Automatic</option>
                    {[...new Set([...glyphs, ...(d?.icon ? [d.icon] : [])])].map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
              </div>
              <Field
                name="location"
                label="Location"
                value={d?.location.join(' / ')}
                list="ki-places"
                hint="Site / Floor / Room"
              />
              <datalist id="ki-places">
                {locationOptions(state).map((l) => (
                  <option key={l} value={l} />
                ))}
              </datalist>
              <Field name="owner" label="Owner" value={d?.owner} />
              <Note value={d?.note} />
              {d?.pinned && <Check name="unpin" label="Clear pinned position" />}
              <details open>
                <summary>Connections</summary>
                <DeviceSelect
                  name="via"
                  label="Primary uplink"
                  items={devices}
                  value={d?.via}
                  omit={id}
                  blank={auto?.via ?? 'Automatic'}
                />
                <Field
                  name="medium"
                  label="Connection type"
                  value={d?.medium}
                  hint={auto?.medium ?? 'Automatic'}
                  list="ki-media"
                />
                <datalist id="ki-media">
                  {['Ethernet', 'Wi-Fi', 'Wireless mesh', 'USB', 'Bluetooth', 'Guest'].map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
                {id &&
                  state.links
                    ?.filter((l) => l.from === id || l.to === id)
                    .map((l) => (
                      <button
                        key={l.id}
                        type="button"
                        className="ki-jump"
                        onClick={() => navigate({ type: 'link', id: l.id })}
                      >
                        {l.label} · {devices.get(l.from === id ? l.to : l.from)}
                        <Icon name="chev" size={14} />
                      </button>
                    ))}
              </details>
              <details>
                <summary>Applications and services</summary>
                {host?.groups.map((g) => (
                  <button
                    key={g.id}
                    className="ki-jump"
                    type="button"
                    onClick={() => navigate({ type: 'app', id: g.id })}
                  >
                    {g.name}
                    <Icon name="chev" size={14} />
                  </button>
                ))}
                <p>Expand a service to edit its display name. Clear the name to use its original label.</p>
                <ServiceList
                  services={services.filter((s) => s.hostId === id || d?.sources?.includes(s.hostId))}
                  names={state.serviceNames}
                />
                <button type="button" className="ki-jump" onClick={() => navigate({ type: 'app', id: '', host: id })}>
                  Create application <Icon name="plus" size={14} />
                </button>
              </details>
              <details>
                <summary>Source associations · {d?.sources?.length ?? 0}</summary>
                <p>
                  Check an interface to associate its reports. Uncheck to release it. Matching IDs are linked
                  automatically.
                </p>
                <div className="ki-list">
                  {choices.map((key) => {
                    const o = sources.get(key);
                    return (
                      <Check
                        key={key}
                        name="source"
                        value={key}
                        label={[o?.name || key, o?.ip, o?.mac].filter(Boolean).join(' · ')}
                        checked={d?.sources?.includes(key)}
                      />
                    );
                  })}
                </div>
              </details>
            </>
          )}
          {type === 'app' && (
            <>
              <details open={planning || !!a?.moveTo || a?.planned}>
                <summary>Planning</summary>
                {planning && id && <p>Save future changes here. The fields below this section edit current details.</p>}
                <Check name="planned" label="Only show in Planned" checked={a?.planned ?? (planning && !id)} />
                <DeviceSelect name="moveTo" label="Future host" items={devices} value={a?.moveTo} blank="Unchanged" />
              </details>
              <Field name="name" label="Application name" value={a?.name ?? group?.name} required />
              <label>
                Host
                <select name="host" required value={hostId} onChange={(e) => setHostId(e.target.value)}>
                  <option value="">Select host</option>
                  {[...devices].map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <DeviceSelect
                name="appId"
                label="Keepwatch app"
                items={new Map(apps.map((x) => [x.id, x.name]))}
                value={a?.appId}
                blank={group?.check ? `Automatic · ${group.check.name}` : 'Automatic'}
              />
              <Field name="url" label="URL override" value={a?.url} hint={group?.check?.urls[0]?.url ?? 'https://…'} />
              <Note value={a?.note} />
              <Check name="development" label="Development application" checked={a?.development} />
              <details open>
                <summary>Services</summary>
                <label>
                  Compose project
                  <input
                    list="ki-projects"
                    name="project"
                    value={project}
                    onChange={(e) => setProject(e.target.value)}
                    placeholder="Manual grouping"
                    maxLength={180}
                  />
                </label>
                <datalist id="ki-projects">
                  {[...new Set(liveServices.map((s) => s.composeProject).filter(Boolean))].map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
                <p>
                  {project
                    ? 'Project members follow Compose. Uncheck an automatic member to exclude it.'
                    : 'Choose services to include or enter a project to follow Compose automatically.'}
                </p>
                <div className="ki-list">
                  {serviceNames.map((name) => {
                    const service = liveServices.find((s) => s.name === name);
                    const automatic = !!project.trim() && project.trim() === service?.composeProject;
                    const excluded = a?.exclude?.includes(name);
                    return (
                      <ServiceMember
                        key={`${hostId}:${name}:${automatic}`}
                        name={name}
                        automatic={automatic}
                        initial={automatic ? !excluded : !!a?.services.includes(name)}
                        state={service?.state}
                      />
                    );
                  })}
                  {a?.exclude
                    ?.filter((name) => !liveServices.some((s) => s.name === name))
                    .map((name) => (
                      <Check key={name} name="exclude" label={`Keep exclusion · ${name}`} value={name} checked />
                    ))}
                </div>
                <Field name="extra" label="Additional service names" hint="api, worker" />
              </details>
              {group && group.members.length > 0 && (
                <details>
                  <summary>Service display names</summary>
                  <p>Clear an override to restore its original label.</p>
                  <ServiceList services={group.members} names={state.serviceNames} />
                </details>
              )}
              <details>
                <summary>Dependencies · {a?.dependsOn.length ?? 0}</summary>
                {affected.length > 0 && (
                  <p>Direct and indirect dependents · {affected.map((g) => g.name).join(', ')}</p>
                )}
                <p>Choose the applications this one requires.</p>
                {state.applications
                  .filter((x) => x.id !== id)
                  .map((x) => (
                    <Check
                      key={x.id}
                      name="dependency"
                      label={x.name}
                      value={x.id}
                      checked={a?.dependsOn.includes(x.id)}
                    />
                  ))}
              </details>
            </>
          )}
          {userStored && (
            <div className="ki-actions">
              {d && (
                <button type="button" onClick={() => void commit('clear')}>
                  Reset device overrides
                </button>
              )}
              <button type="button" className="ki-danger" onClick={() => void commit('remove')}>
                Remove {nouns[type].toLowerCase()}
              </button>
            </div>
          )}
        </fieldset>
      </div>
      <footer>
        {error && <p role="alert">{error}</p>}
        {stale ? (
          <p role="alert">The inventory changed. Reopen this panel to edit the latest revision.</p>
        ) : !state.editable ? (
          <p>Read-only inventory</p>
        ) : null}
        <div>
          <button type="button" onClick={() => navigate()}>
            Cancel
          </button>
          <button type="submit" disabled={!state.editable || busy || stale}>
            {busy ? 'Saving…' : id ? 'Save changes' : `Add ${nouns[type].toLowerCase()}`}
          </button>
        </div>
      </footer>
    </form>
  );
}

function ServiceMember({
  name,
  initial,
  automatic,
  state,
}: {
  name: string;
  initial: boolean;
  automatic: boolean;
  state?: string;
}) {
  const [active, setActive] = useState(initial);
  return (
    <label className="ki-check">
      <input
        type="checkbox"
        name={automatic ? undefined : 'service'}
        value={name}
        checked={active}
        onChange={(e) => setActive(e.target.checked)}
      />
      {automatic && !active && <input type="hidden" name="exclude" value={name} />}
      <span>
        {name}
        <small>
          {automatic ? 'Compose · ' : ''}
          {state ?? 'Unobserved'}
        </small>
      </span>
    </label>
  );
}
