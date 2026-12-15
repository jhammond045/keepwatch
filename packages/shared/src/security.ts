/** Daily software checks. A scanner result contains package metadata only. */
export type Risk = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';

export interface PackageRisk {
  name: string;
  installed: string;
  fixed?: string;
  severity: Risk;
  /** Countable vulnerability ids, such as CVEs. */
  advisories: string[];
  /** Related advisory groups (Arch AVG ids). Linked for context, never counted. */
  references?: string[];
  /** Newly reported advisories, severity changes or new fixes since the previous usable scan. */
  changed?: string[];
}

export interface PackageUpdate {
  name: string;
  installed: string;
  candidate: string;
  security: boolean;
}

export interface ScanTarget {
  kind: 'host' | 'image' | 'app';
  /** For images, the immutable Docker image ID. */
  id: string;
  label: string;
  containers?: string[];
  checkedAt?: string;
  packages: number;
  eol?: boolean;
  /** When set, any retained results are from a previous check. */
  error?: string;
  risks: PackageRisk[];
}

export interface SecurityScan {
  hostId: string;
  attemptedAt: string;
  os?: string;
  kernel?: string;
  /** Installed kernel referenced by /boot/vmlinuz, when available. */
  bootKernel?: string;
  docker?: string;
  reboot?: boolean;
  /** Source of host package updates. Older reports omit it and used APT. */
  packageManager?: 'apt' | 'pacman';
  databaseAt?: string;
  updatesAt?: string;
  updates: PackageUpdate[];
  targets: ScanTarget[];
  warnings: string[];
}

export interface SecurityView {
  enabled: boolean;
  running: boolean;
  intervalSeconds: number;
  nextRunAt?: string;
  /** Hosts explicitly included in the scan, including those still awaiting their first run. */
  hosts: { hostId: string; scan?: SecurityScan }[];
}
