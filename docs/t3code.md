# T3 Code

The optional `t3code` connector reads which projects [T3 Code](https://t3.codes) knows on each of your machines, so
Keepwatch can tie an app to its source and open it in T3 Code. It is read-only and never reads threads.

## What it reads

Every interval (10 minutes by default) Keepwatch connects to each configured T3 Code server's MCP endpoint (`/mcp`)
and calls three read tools:

- `t3_environment_links`: the server's own environment and the environments linked to it;
- `t3_environment_read`: each environment's label and OS;
- `t3_project_list`: each environment's projects (id, title, workspace root, repository identity, archived).

One server reaches every environment it is linked to, so one token usually covers all your machines. A linked
environment that is unreachable, unreadable or whose link expired is listed with that status and keeps the projects
the last read found for it, marked stale. So does one whose project list runs past 20 pages of 200 (status
`truncated`, with a warning on Settings). Keepwatch keeps the last good read per server in `inventory.db`; a failed
read keeps it and shows the error.

It keeps, per project: the environment id, project id, title, workspace root, the repo's canonical key, display name
and root folder, and whether it is archived. Nothing else: no threads, messages, scripts, models or settings.

Projects are grouped the way T3 Code groups them: by repo key (such as `git.example.test/owner/name`, the same on
every machine), else by `environmentId:workspaceRoot`. If you changed T3 Code's sidebar grouping, set `grouping` to
match (`repository`, `repository_path` or `separate`) so links land on the same group.

## Set up

On the machine running the T3 Code server, issue a read-only MCP token and keep it in a file only Keepwatch's user
can read:

```sh
install -m 0600 /dev/null ~/.config/keepwatch/t3code.token
t3 auth session issue --scope orchestration:read --subject mcp-client --label keepwatch --ttl 365d --json \
  > ~/.config/keepwatch/t3code.token
```

`--subject mcp-client` is required: T3 Code only accepts MCP client sessions on `/mcp`. The `--json` output holds
the token and its expiry; Keepwatch reads both (a file with the bare token works too, but then the expiry is unknown).
Note the `sessionId` it prints: `t3 auth session revoke <sessionId>` revokes it. There is no narrower scope than
`orchestration:read`, which also lets the holder read threads, so keep the file mode 0600 (0400 works too).
Keepwatch refuses a token file anyone else can read, a symlink, or one over 8 KB, and never calls a thread tool. It
opens the file once and checks the mode of the file it reads.

```yaml
t3code:
  interval: 10m
  servers:
    - id: home                                   # optional, default t3
      url: http://127.0.0.1:3773                 # where Keepwatch reaches T3 Code
      token_file: ~/.config/keepwatch/t3code.token
      public_url: https://t3.example.test        # optional: where your browser reaches it, for links
      hosts:                                     # optional: environment id or label → Keepwatch host id
        laptop: studio-mac
```

An environment whose label is a Keepwatch host's id or name matches it on its own; `hosts` covers the rest.

## Findings

- **T3 Code token expires soon** (warn) from 30 days before the expiry in the token file.
- **T3 Code token refused** (crit) once it expired, or when T3 Code answers 401 or 403.
- **T3 Code unreadable** (warn) when the server can't be reached or answers something unexpected. It shows next to
  an expiry warning, never instead of it.

Issue a new token as above to clear them. Settings shows the collector's last error.

## Where it shows

- `GET /api/t3/environments`: servers (origin, last read, error, token expiry) and environments (label, OS, link
  status, project count, the Keepwatch host it runs on).
- `GET /api/t3/projects`: logical projects with their checkouts and links; `?environment=<id>` keeps one environment.
- MCP: `t3.environments` and `t3.projects` (read).
- **Not in git** on the App map, and MCP `code.unversioned`: projects whose folder isn't a git repo or has no
  remote (see [Apps](apps.md#not-in-git)).
- The host page's **Code** tab: when T3 Code has projects on that host outside its agent's scan roots, it shows the
  `inventory.locations.roots` line to add to the agent config. Keepwatch can't change an agent's config itself.

## Links

- A project: `<origin>/projects/<url-encoded key>`, T3 Code's project page for the whole group. This is the link
  Keepwatch shows.
- One checkout: `<origin>/settings/projects?project=<key>&machine=<environmentId>&checkout=<environmentId:root>`.
  It only opens in a T3 Code client connected to that machine.

`<origin>` is `public_url`, else `url`.
