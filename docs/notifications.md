# Notifications

Keepwatch can tell you when something needs you, so you don't have to keep the page open. It sends to
[ntfy](https://ntfy.sh), [Pushover](https://pushover.net), a Discord channel or any webhook. Notifications are off by default.

## What gets sent

- **A new finding** at or above `min_severity`. Each finding is sent once. It is sent again only if its severity
  rises (for example from `warn` to `crit`) or a [daily security scan](security-scans.md) finds a new
  high or critical advisory, published fix or APT security update on a host with an open package finding.
- **An approval waiting**, when the assistant or a schedule asks to run something. Turn off with `approvals: false`.
- **A resolved finding**, when one has been gone for 15 minutes. Off unless `resolved: true`.

A [muted](configuration.md#mutes) finding, or any finding of a muted host, sends nothing. Keepwatch checks mutes
right before each message goes, so a message still waiting (held for quiet hours or over the rate limit) is dropped
if its finding or host is muted by then, and a digest or summary goes without it. A muted finding still counts as
there: muting it never sends "resolved", and when the mute ends it is not sent again as new. If it cleared while
muted, it is forgotten without a resolved message, even if the mute ends before the 15 minutes are up. What you were
never told is sent once the mute ends: a finding that first appeared, or rose in severity, while muted.

Whether a waiting message is muted is decided from what it was about when it was queued: its finding id and its host.
A finding mute drops messages about that finding. A host mute drops messages about that host's findings, under any of
its ids, and nothing else: findings that span hosts, such as UPnP ports or public sites without a login, carry no
host, so only a mute on the finding itself silences them. That holds for messages and findings recorded by earlier
versions too, which gave these findings the host of one forward.

Known limitation: a host mute follows a Proxmox guest to the Beszel system matched to it, but for notifications each
id is its own finding. If an outage moves from one id to the other while muted (Proxmox stops reporting the guest
and Beszel goes on reporting it), it alerts once more under the new id when the mute ends. Keepwatch never carries
what was sent from one id to the other, since the system may later match a different guest, whose alerts must not
be silenced by the old one's.

Findings recorded before Keepwatch kept host ids have no known host. One that clears before it is seen again is
forgotten without a resolved message, and while any mute is in force, messages held from that version are dropped,
since no mute can be ruled out for them. Held approvals always go.

Each message has a short title, one to three evidence lines, and a link to the page when `server.public_url` is
set. Sent ids, recent send times and every message not sent yet are kept in `<data_dir>/notify.db`, so a restart
neither sends them again, loses them, nor resets the rate limit. A change is recorded and queued together, so it is
never marked as sent without its message waiting. Each message is tried once; a channel that fails is logged, not
retried. If Keepwatch stops in the middle of a send, that message goes again after the restart. Waiting messages go
out after the next snapshot, when Keepwatch starts, and when the rate limit frees or quiet hours end, without waiting
for something else to change.

### Upgrading and going back

The first start of this version upgrades `notify.db` (v3: one queue for every waiting message). The upgrade is one
way. An older Keepwatch still starts on the upgraded file and keeps sending, but it never sends the messages that
were waiting in the new queue. To be able to go back exactly, stop Keepwatch and copy the file first:

```sh
cp <data_dir>/notify.db <data_dir>/notify.db.bak   # with Keepwatch stopped; copy notify.db-wal too if it exists
```

Restore the copy, with Keepwatch stopped, before you start the older version.

Keepwatch never sends a message in demo mode. "Send test" there is simulated.

## Quiet hours

`quiet_hours: "22:00-07:00"` uses the lab timezone and may wrap midnight. During quiet hours only `crit` messages go
out. Everything else is held and sent as one digest ("3 alerts during quiet hours") once quiet hours end. A message
still waiting for room in the rate limit when quiet hours begin is held too. The digest lists waiting approvals
first, then the oldest findings, and counts the rest ("+12 more"). New messages go before the digest, as they did
before the queue.

## Rate limit

At most 10 messages go out in any 10 minutes. When more are waiting, the last free slot carries one summary
("6 more alerts") instead. Messages that arrive while the window is full wait for room. A message dropped because of
a mute takes no slot.

## Setup

```yaml
notify:
  enabled: true
  min_severity: warn
  quiet_hours: "22:00-07:00"
  channels:
    - { kind: ntfy, url: https://ntfy.example.test, topic: lab-alerts, token_file: ~/.config/keepwatch/ntfy-token }
    - { kind: pushover, token_file: ~/.config/keepwatch/pushover-token, user_file: ~/.config/keepwatch/pushover-user }
    - { kind: discord, webhook_file: ~/.config/keepwatch/discord-webhook }
    - { kind: webhook, url: https://hooks.example.test/keepwatch, secret_file: ~/.config/keepwatch/webhook-key }
```

Secrets only come from files (mode 0600 is a good idea), never from the YAML or `env:`. Keepwatch reads them when it
sends. The Settings page shows each channel's kind and host only, never a topic, token, path or webhook URL. Send
errors are reduced to a short code (`HTTP 403`, `Timed out`, `Network error`) before they reach logs or the API.

Restart Keepwatch after you edit the file, then use **Send test** on the Settings page.

### ntfy

Keepwatch publishes JSON to the server URL with the topic, title and evidence lines.

| Severity | Priority | Tag |
| --- | --- | --- |
| `crit` | 5 (urgent) | `rotating_light` |
| `warn` | 4 (high) | `warning` |
| `info` | 3 (default) | `information_source` |

Resolved messages use priority 3 and `white_check_mark`. Every message also has the `keepwatch` tag. With a link,
tapping the notification opens the page. `token_file` is sent as `Authorization: Bearer <token>`.

### Pushover

Create an application at [pushover.net/apps](https://pushover.net/apps/build) and put its API token in `token_file`.
Put your user key (or a group key) in `user_file`. Keepwatch posts a form to
`https://api.pushover.net/1/messages.json` with the title, evidence lines and, with `server.public_url`, the page link
as `url` ("Open Keepwatch").

| Severity | Priority |
| --- | --- |
| `crit` | 1 (high, bypasses the user's quiet hours) |
| `warn` | 0 (normal) |
| `info` | -1 (quiet, no sound) |

Resolved messages use -1. Optional keys:

- `device`: send to these devices, comma separated (`phone,tablet`). All devices when unset. Pushover sends to all
  active devices if a name is wrong or that device is disabled, and ignores `device` when `user_file` holds a group
  key.
- `sound`: a Pushover sound name, such as `siren`.
- `crit_priority: 2`: send `crit` as an emergency alert that repeats every `retry` seconds (default 300, at least 30)
  until you acknowledge it in the app or `expire` seconds pass (default 3600, at most 10800). Off unless you set it.
  Pushover stops after 50 repeats either way, so `retry: 30` stops after 25 minutes even with `expire: 10800`.

Settings shows the channel as Pushover on `api.pushover.net`. The token and user key are never shown or logged.

### Discord

Create a webhook on the channel (Channel settings, Integrations, Webhooks) and put its full URL in `webhook_file`.
Each message is one embed coloured by severity. Mentions are disabled.

### Webhook

Keepwatch POSTs JSON:

```json
{
  "type": "finding",
  "severity": "crit",
  "title": "Disk 2 wearing out",
  "basedOn": ["12 bad sectors"],
  "link": "https://keepwatch.example.test/hosts/nas",
  "at": "2026-12-11T12:00:00.000Z"
}
```

`type` is `finding`, `resolved`, `approval`, `digest`, `summary` or `test`. `link` is `null` without
`server.public_url`. With `secret_file`, the request has an `X-Keepwatch-Signature: sha256=<hex>` header: the
HMAC-SHA256 of the raw body with the file's contents as the key. Check it before you trust the body.

```ts
const expected = `sha256=${createHmac('sha256', key).update(rawBody).digest('hex')}`;
const ok = header.length === expected.length && timingSafeEqual(Buffer.from(header), Buffer.from(expected));
```

Each send times out after 10 seconds. Redirects are not followed.
