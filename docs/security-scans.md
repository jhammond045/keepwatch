# Daily security scans

Open **Security** to see the last check and the next run. Select a host and review **Advisories** for
published fixes, **Updates** for APT or pacman candidates, or **Coverage** for checked apps, image tags and container
names. Filter by host packages, applications or Docker images, then expand a package to see the advisory IDs.
Search by CVE, package, severity or container.
After applying updates, use **Scan now** to verify the result. Manual scans require owner login.

## Set up

1. Install [Trivy](https://trivy.dev/latest/getting-started/installation/) on each selected Linux machine.
   Keepwatch was tested with Trivy 0.77.0. Use a trusted distribution or verify the release checksum.
   The scanner must be available in `/usr/local/bin`, `/usr/bin`, `/bin` or `~/.local/bin` for the account doing
   the check. Allow several GB for its cache and access to the Trivy database mirrors. Trivy checks for fresh
   vulnerability data before scanning. It may also download the Java index when it encounters JARs.
   On Arch Linux, see [Arch Linux hosts](#arch-linux-hosts). Trivy is then only needed for apps and images.
2. For a remote machine, set up key-based SSH from the Keepwatch service account and verify the host key.
   Use a dedicated unprivileged login where possible. Keepwatch uses batch mode and strict host key checking.
   Only destinations in your config are contacted. An agent token or Proxmox inventory entry alone grants
   no scan access. When Keepwatch runs in Docker, use SSH to check the actual host. A local check inside the
   Keepwatch container only sees the container.
3. Add the following under `collectors` in your live config. Match the IDs shown by Keepwatch.
   Omit `ssh` only for the local machine. See the [configuration reference](configuration.md#collectorssecurity).

```yaml
collectors:
  security:
    enabled: true
    hosts:
      - host_id: pve:qemu:122
        app_roots: [/srv/projects]
        apps:
          - { name: Portal, path: /srv/portal }
      - host_id: pve:qemu:123
        ssh: keepwatch@media.example.test
        docker: false
```

4. Restart Keepwatch. The server runs the first check at startup and every 24 hours from the start of the
   most recent scan, including manual scans. A restart resumes the saved schedule or catches up if overdue.
   It keeps the latest report per host in `security.db` in the data directory. Protect that directory as
   the reports include system versions, package and container names. A changed target configuration schedules
   a fresh scan. Demo mode uses synthetic results and stdio MCP does not start a second scan.

## Reading the results

- **Known advisories** come from Trivy's vulnerability database. A package match warrants review. It does
  not establish that a service is exploitable or compromised. A published fixed version may be unavailable
  in your configured repositories. Review distribution backports and affected versions before upgrading.
- **Host** reports OS, running kernel, Docker version, installed OS packages and supported libraries that
  Trivy can read. Home directories, common mount points, Docker data, caches and virtual filesystems are
  excluded from the system walk. APT uses existing package indexes and marks candidates listed in security
  repositories. A missing or old successful refresh stamp raises a warning. Keep the distribution's index
  refresh enabled independently. A pending reboot uses the distribution's reboot-required marker.
  If `/boot/vmlinuz` points to a different installed kernel, the report shows both versions. A custom
  bootloader configuration may choose another kernel.
- **Apps** scans supported manifests in the named directories, including development dependencies.
  For local `app_roots`, Keepwatch reads process names and working directory links for common language runtimes,
  then looks up to the nearest supported manifest below the configured parent. It checks up to 64 such projects.
  Inaccessible processes, unusual launchers and projects started outside their directory may be missed.
  Add important directories explicitly under `apps` even if the process is sometimes stopped.
- **Docker** checks each distinct local image ID in use at scan time, including OS and language packages.
  Keepwatch never pulls images or sends image names to registries to check tags. Newer upstream tags, packages
  installed in a container's writable layer, bind mounts and other container runtimes are outside this check.
  Images without a supported inventory appear as gaps. Software installed by hand, firmware and appliances
  can require separate vendor checks. APT is the source for ordinary upgrades on Debian and Ubuntu.
- **Coverage** shows failures and end-of-support warnings. Keepwatch retains a failed target's last known
  findings with the earlier timestamp. Advisory data over 48 hours old is rejected. The UI flags a host scan
  over 25 hours old. Commands have deadlines and bounded output. Image scans run serially with two Trivy workers.
  Trivy runs only the vulnerability scanner with telemetry disabled and offline dependency resolution.
  It may write scanner caches. Keepwatch never installs packages, restarts workloads or reboots a machine.

**Needs you** groups package issues by host. Critical advisories raise a critical finding. High advisories,
published fixes, security repository updates, unsupported OS versions, missing checks and reboots raise warnings.
Other APT updates are informational. [Notifications](notifications.md) can send a new alert while the original
finding remains open. A new or changed row can mean a newly matched package, a reclassified advisory or
a newly published fix. Detection depends on feed publication and the next successful run.

## Arch Linux hosts

Trivy has no Arch Linux advisory data, so on a host whose `/etc/os-release` names `arch` in `ID` or `ID_LIKE`
(Arch, Manjaro, EndeavourOS, Omarchy and similar) Keepwatch checks host packages with tools from the official repos:

```sh
sudo pacman -S --needed arch-audit pacman-contrib
```

- **Advisories** come from [arch-audit](https://gitlab.archlinux.org/archlinux/arch-audit), which downloads the
  [Arch Security Team tracker](https://security.archlinux.org) on each run and matches it against the local package
  database. Each row shows the package, its installed version (from `pacman -Q`), the advisory's severity and its
  CVE IDs, with a link to the AVG group. Counts include each CVE once; the AVG is counted only when it lists none. A fixed version appears only once the fix has reached the stable repositories. Fixes still in
  `[testing]` show as not yet fixed. The tracker covers official repository packages only. AUR and other custom
  repository packages are not checked. The host needs access to `security.archlinux.org`.
- **Updates** come from `checkupdates`, which syncs a private copy of the sync databases and never touches the
  system database. Keepwatch gives it a fresh directory from `mktemp -d` (mode 0700, owned by the login) instead of
  the shared default in `/tmp`, removes it after every run, including when the deadline is hit, and then reads
  the copy itself with `pacman -Qu`. "No updates" counts only when that query succeeds without warnings. Packages in
  `IgnorePkg` are left out. This check refuses a root login, so use an unprivileged SSH login. A candidate is marked as a security update only when its version
  reaches an advisory's fixed version and the installed version is still below it, compared with pacman's
  `vercmp` rules. When `arch-audit` fails, updates
  are still listed but not classified, and Coverage says so.
  Keepwatch never runs `pacman -Sy`, `-Syu` or anything else that changes the system.
- **Reboot** is reported when the running kernel's modules are gone from `/usr/lib/modules`, which is what happens
  when a kernel package upgrade replaces it. Hooks that keep old module directories hide this signal.
- If `arch-audit` or `checkupdates` is missing or fails, Coverage shows the gap and keeps the last known results.
  If the host's package manager changed since the last check (for example, rebuilt from Debian to Arch), the old
  updates and host advisories are dropped instead.
- Application and Docker image checks still use Trivy and are unchanged. Without either, Arch hosts need no Trivy.

## Optional Docker image helper

Direct Docker access is root-equivalent. If the SSH user lacks it, `docker: socket` lets the login request a
fixed report from a socket-activated systemd service. Only the service gets the Docker group. It never reads
a command from the socket. Treat the helper and Trivy as privileged code and keep both updated.

Build on a trusted machine matching the target architecture.

```sh
bun build apps/server/src/security/image-helper.ts --compile --minify \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile dist/keepwatch-images
```

On the target install the compiled binary as `/usr/local/lib/keepwatch-images/report` and a verified Trivy
binary as `/usr/local/lib/keepwatch-images/trivy`. Both files and the directory should be root-owned and
mode 0755. Install the [service](systemd/keepwatch-images@.service) and [socket](systemd/keepwatch-images.socket)
under `/etc/systemd/system`. Set `SocketUser` to the SSH login. The login needs OpenBSD netcat (`nc -d -U`).
Then run `sudo systemctl daemon-reload` and `sudo systemctl enable --now keepwatch-images.socket`.
The helper maintains a separate cache. Its first scan may take several minutes. Use **Scan now** to verify
that Coverage lists the running images. To disable, change the host configuration and stop and disable the socket.
