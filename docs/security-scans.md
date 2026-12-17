# Daily security scans

Open **Security** to see the last check and the next run. Select a host and review **Advisories** for
published fixes, **Updates** for APT candidates, or **Coverage** for checked apps, image tags and container
names. Filter by host packages, applications or Docker images, then expand a package to see the advisory IDs.
Search by CVE, package, severity or container.
After applying updates, use **Scan now** to verify the result. Manual scans require owner login.

## Set up

1. Install [Trivy](https://trivy.dev/latest/getting-started/installation/) on each selected Linux machine.
   Keepwatch was tested with Trivy 0.77.0. Use a trusted distribution or verify the release checksum.
   The scanner must be available in `/usr/local/bin`, `/usr/bin`, `/bin` or `~/.local/bin` for the account doing
   the check. Allow several GB for its cache and access to the Trivy database mirrors. Trivy checks for fresh
   vulnerability data before scanning. It may also download the Java index when it encounters JARs.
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
