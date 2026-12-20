# Apps

An application in the [Fleet map](fleet-map.md) can describe the whole app: where its code lives, where it runs, and
how people reach it. Keepwatch fills in the rest from what keepwatch-agent's [inventory](../apps/agent/README.md) and
the [T3 Code connector](t3code.md) report, follows the code when it moves, and suggests links it can't be sure of.

```yaml
applications:
  - id: site-builder
    name: Site builder
    host: edge
    aliases: [sites, builder]
    description: Builds and serves the small business sites.
    code:
      - { role: source, kind: t3-project, key: git.example.test/lab/site-builder }
      - { role: deploy, kind: directory, host: edge, path: /srv/site-builder, marker: site-builder }
    deployments:
      - name: prod
        components:
          - { kind: unit, host: edge, name: site-builder.service }
          - { kind: data, host: nas, path: /volume1/sites }
        endpoints:
          - { url: https://www.example.net, network: public, monitor: site-own, proxy: www.example.net }
          - { host: edge, port: 8080, network: lan }
      - name: dev
        components:
          - { kind: unit, host: devbox, name: site-builder-dev }
        endpoints:
          - { url: http://devbox.tail-example.ts.net:3105, network: tailnet, monitor: builder }
```

## Deployments

Each deployment has a unique `name` and lists `components` and `endpoints`.

- **Components** run on any host: `unit` (a systemd service or timer; `name` with or without `.service`; see
  [User units](#user-units)),
  `container`, `compose` (a Compose project), or a `deploy` or `data` folder (`path`). Units show their state from the
  agent's inventory, containers and Compose projects from the services Keepwatch already collects.
- **Endpoints** are a `url`, or a `host` and `port`, with a `network`: `public`, `tailnet` or `lan`. `monitor` names
  a monitor or Keepwatch app whose status it shows; `proxy` names the reverse proxy route in front of it.

Keepwatch also adds components nobody wrote down: units and containers that run from one of the app's code, deploy
or data folders (by working directory, `ExecStart` or Compose folder), and units, containers and Compose projects
named after the app's id, name or an alias (`site-builder.service`, `site-builder-worker.timer`). A name matches a
whole id, name or alias, alone or followed by more words after a `-`, `_` or `.` separator, never part of a word:
`site` doesn't match `website.service`, and `site-builder-worker.timer` goes to `site-builder`, not `site`, because
the longest match wins. Containers must match in full (`shop`, not `shop-db-1`). When two apps match equally, the unit
joins neither and is suggested instead. Anything in the app's `exclude` list never joins it by inference, whether by
folder, by name or by Compose project; services the app lists by name still do. They join the
deployment that already runs on their host. The app's launcher URLs become endpoints of the first deployment.

### User units

A unit component is a system unit unless it says it is a user unit, the way an app's `services` list and the
restart runbook's `user_units` write them too:

```yaml
components:
  - { kind: unit, host: edge, name: status-feed-digest.timer, user: deploy }   # deploy's user unit
  - { kind: unit, host: edge, name: user/deploy/status-feed-digest.timer }      # the same
  - { kind: unit, host: edge, name: user/notes.service }                        # any user's notes.service
  - { kind: unit, host: edge, name: notes.service }                             # the system unit, else any user's
```

A user unit matches only a user unit on that host, of the user it names. A plain name matches the system unit of
that name, else any user's. Units found by folder or by name include user units too, and `exclude` takes
`user/<name>` and `user/<user>/<name>`. In the legacy `services` list (on the app's `host`) the same forms name
units: `user/deploy/status-feed-digest.timer` is deploy's unit and only deploy's; a plain name is the system unit,
else any user's, and still names a container of that name too. A plain name that is no unit there is left to the
containers; a user unit that isn't there shows as missing or unknown, as a component would. The app page shows a `user: deploy` badge next to a user unit, as the host's
**Code** tab does. User units show up once the host's agent reads them (`inventory.user_units` for a root agent,
see the [agent README](../apps/agent/README.md#user-units)). A user unit is `missing` only when the agent read that
user's units in full (any user's, for one that names nobody); otherwise its state is unknown. An older agent
doesn't say whose units it read, so its user units never count as missing.

## Code links

`code` lists up to 20 links, each with a `role` (`source`, `deploy` or `data`):

- `kind: t3-project` with the T3 Code project `key` (a repo key such as `git.example.test/lab/site-builder`, as
  `t3.projects` shows it), or `environmentId` and `projectId` for one checkout.
- `kind: directory` with `host` and `path`. `rootCommit`, `remote` and `marker` are optional: Keepwatch learns them
  the first time it finds the folder.

A link's copies are every place it is found; one of them is the primary (where it was last, else on the written
host). Each copy shows its branch, last commit and whether it has uncommitted changes.

### Identity and moves

Keepwatch recognises code by, in order: the T3 Code project key or id, the repo's root commit (with its remote), the
folder's `.keepwatch-app` marker, then the path. A root commit without a matching remote is shared by forks and copies
of a template, so on its own it only follows a clone on the host the link was last on, with the same folder name, or
with the same marker; any other clone with that history is suggested for the app, never followed. So when a repo is moved or re-cloned somewhere the agent scans, on the same
host or another, the link follows it. The app shows a moved badge, an event and an info finding for 24 hours; update
the path when convenient. A T3 checkout (by key or id) whose folder the agent covers but no longer sees is found by its root
commit instead. Checkouts in T3 Code environments that match no Keepwatch host are kept apart per environment, even
at the same path.

When code isn't found anywhere for over an hour, the app gets a warning finding. Absence only counts when it is
confirmed on every run of that hour: the host's agent reported recently with a complete scan (not cut off at the
limits, no walk skipped), and the folder is one the walk would have found: at most two levels under a root, through no
hidden or skipped folder (`node_modules`, `vendor`, `target`, `dist`, `build`, …) and not inside another location.
For a T3 Code link with no host, its environment must have been read in full by a server whose last read worked. Any
run that can't confirm it restarts the hour, so a host or environment that goes offline never makes a link missing,
and the state is just unknown. The link stays; it resolves again when the code comes back. Link state for apps and
links removed from the document is dropped.

## The app page

**Apps → App map** (`/applications`) lists every application; search matches names, aliases, unit and container
names, folders and T3 Code project titles, and so does **Find anything**. **Not in any app** lists the units and
containers on hosts with an inventory that no app claims; the Services page and each host's **Code** tab have the same
filter, and show app chips next to what belongs to an app.

An app's page shows its code (each copy with branch, last commit, a dot for uncommitted changes and a moved badge),
then each deployment by host with its components and endpoints (network badges and monitor status), suggestions and
recent activity. **Edit** changes aliases, description, code links and deployments, and saves a new Fleet map
revision (it needs an owner login, like the map). The editor saves against the revision it opened: when someone
saved the map meanwhile, the save is refused with a conflict rather than overwriting their change, so reopen the
editor. Fields the form doesn't show (a component's folder beside its unit name, a host and port behind an endpoint
URL) are kept. Info and warning findings about an app link to its page.

### Opening code

Each copy of the code has:

- **T3**: opens that checkout in T3 Code, and **Open in T3 Code** opens the project.
- **Editor**: `fleet.editor_url`, by default `vscode://vscode-remote/ssh-remote+{host}{path}`, with the Keepwatch host
  id as `{host}`. Use an SSH alias as the host id, or another template such as `cursor://…` or `zed://…`. The
  template is trusted configuration, so any editor scheme works except `javascript:`, `data:`, `vbscript:`, `blob:`,
  `file:`, `about:` and `filesystem:`. `{host}` and `{path}` are URL-encoded and may only appear in the path, query
  or fragment, never in the scheme or after `//` before the first `/`, so a host or folder name can't change which
  site or app the link opens.
- **Folder**: a `file://` link, only when this browser runs on that host.
- **Path** and **SSH** copy the folder and `ssh -t -- 'host' 'cd '\''path'\'' && exec "$SHELL" -l'`, a login
  shell in the folder, quoted for any path. There is no SSH command for a host id that starts with `-` or holds
  spaces, quotes or control characters.

**Links** on the app page sets this browser's own editor URL and the host it runs on; they stay in the browser.

The in-browser demo (GitHub Pages) has no server to resolve apps, so its App map is empty; run Keepwatch in demo mode
to try it.

## Not in git

Keepwatch lists the projects that aren't safely in version control, so you (or an AI agent, through MCP
`code.unversioned`) can fix them later with `git init` and a push:

- **T3 Code projects** whose folder isn't a git repo, or is one without a remote. T3 Code gives a project with no
  repo a key of the form `<environmentId>:<path>`; what the host's agent reports at that folder decides. A folder
  the agent reports as a repo without a remote is `no-remote`. A folder a complete, recent scan covers (see
  [Identity and moves](#identity-and-moves)) where the agent found no repo is `not-git`.
- **An app's `source` code links** whose primary copy isn't a git repo (a `.keepwatch-app` folder) or has no remote.

`deploy` and `data` links are never listed: deploy and data folders are legitimately not repos. Nor is a marker
folder that is neither a source link nor a T3 Code project. A project at a folder no agent scan covers (hidden, too
deep, outside the roots, a host without a fresh complete scan, or a T3 Code environment that matches no host) is
**unknown**: Keepwatch can't tell. Unknown projects are listed apart, under **Not scanned**, and never count
toward the finding.

Each item has the host (or the T3 Code environment), the path, the T3 Code project title and link, the app id, the
reason (`not-git`, `no-remote` or `unknown`) and when it was last seen. While any are listed, one **info** finding,
"N projects aren't in git or have no remote", links to the list; there is never one finding per folder.

**Apps → App map → Not in git** (`/applications?show=unversioned`) shows the list, and each host's **Code** tab has
a **Not in git** filter for that host. **Ignore** marks a folder as intentionally unversioned: it saves a Fleet map
revision that adds it to the document's `unversionedIgnore`, and **Restore** takes it off again. You can also write
it by hand:

```yaml
unversionedIgnore:
  - { host: edge, path: /opt/edge-config, note: Generated on the box; the nightly backup keeps it }
```

`host` is the Keepwatch host id, or for a T3 Code environment with no host, its environment id. Ignored items are
served under `ignored` with their note.

`GET /api/code/unversioned` serves `{ items, unknown, ignored }`; `GET /api/fleet/apps` carries the same under
`unversioned`.

## Suggestions

The App map and each app page suggest, without changing anything until you accept:

- a unit or Compose project that runs from a folder an agent found and that no app claims, for the app whose name the
  folder matches, or for a new app;
- a T3 Code project or repo whose name matches an app's id, name or alias, as that app's code.

Ignoring one adds its id to the document's `ignored` list, so it doesn't come back.

## Where it is kept

What you write stays in the Fleet map document, with its revisions in `inventory.db`. What Keepwatch observed (where
each link was last found, its identity, and move and missing events for 90 days) is kept in the same `inventory.db`.
Nothing changes in `keepwatch.db`, so there is no migration.

`GET /api/fleet/apps` serves every resolved app with suggestions and the units and services no app claims;
`GET /api/fleet/apps/:id` serves one.
