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

- **Components** run on any host: `unit` (a systemd service or timer; `name` with or without `.service`),
  `container`, `compose` (a Compose project), or a `deploy` or `data` folder (`path`). Units show their state from the
  agent's inventory, containers and Compose projects from the services Keepwatch already collects.
- **Endpoints** are a `url`, or a `host` and `port`, with a `network`: `public`, `tailnet` or `lan`. `monitor` names
  a monitor or Keepwatch app whose status it shows; `proxy` names the reverse proxy route in front of it.

Keepwatch also adds components nobody wrote down: units and containers that run from one of the app's code, deploy
or data folders (by working directory, `ExecStart` or Compose folder), and units, containers and Compose projects
named after the app's id, name or an alias (`site-builder.service`, `site-builder-worker.timer`). They join the
deployment that already runs on their host. The app's launcher URLs become endpoints of the first deployment.

## Code links

`code` lists up to 20 links, each with a `role` (`source`, `deploy` or `data`):

- `kind: t3-project` with the T3 Code project `key` (a repo key such as `git.example.test/lab/site-builder`, as
  `t3.projects` shows it), or `environmentId` and `projectId` for one checkout.
- `kind: directory` with `host` and `path`. `rootCommit`, `remote` and `marker` are optional: Keepwatch learns them
  the first time it finds the folder.

A link's copies are every place it is found; one of them is the primary (where it was last, else on the written
host). Each copy shows its branch, last commit and whether it has uncommitted changes.

### Identity and moves

Keepwatch recognises code by, in order: the T3 Code project id, the repo's root commit (with its remote), the folder's
`.keepwatch-app` marker, then the path. So when a repo is moved or re-cloned somewhere the agent scans, on the same
host or another, the link follows it. The app shows a moved badge, an event and an info finding for 24 hours; update
the path when convenient. A T3 checkout whose folder the agent covers but no longer sees is found by its root commit
instead.

When code isn't found anywhere for over an hour on a host whose agent scans that folder and reported recently, the
app gets a warning finding. The link stays; it resolves again when the code comes back. On a host that doesn't
report, or a folder outside the agent's roots, the state is just unknown.

## Suggestions

The app list suggests, without changing anything until you accept:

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
