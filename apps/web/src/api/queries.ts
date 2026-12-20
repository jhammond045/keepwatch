import type {
  FleetInventory,
  HistoryMetric,
  HistoryRange,
  InventoryState,
  KeepwatchEvent,
  LogsQuery,
  MuteInput,
} from '@keepwatch/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { inventoryEdit } from '../lib/inventory';
import { scheduleMuteRefresh } from '../lib/mutes';
import { isRunActive, runPollInterval } from '../lib/runFlow';
import { throttle } from '../lib/throttle';
import { actionsApi, type PlanRequest } from './actionsClient';
import { apiClient, fetchJson, isBrowserDemo } from './client';
import type { CreateAppInput, PatchAppInput } from './demoStore';
import { networkApiClient } from './networkClient';

export const queryKeys = {
  session: ['session'] as const,
  health: ['health'] as const,
  overview: ['overview'] as const,
  hosts: ['hosts'] as const,
  host: (id: string) => ['hosts', id] as const,
  services: ['services'] as const,
  apps: ['apps'] as const,
  monitors: ['monitors'] as const,
  metrics: (id: string, metric: HistoryMetric, range: HistoryRange) => ['metrics', id, metric, range] as const,
  backups: ['backups'] as const,
  security: ['security'] as const,
  findings: ['findings'] as const,
  mutes: ['mutes'] as const,
  collectors: ['collectors'] as const,
  network: ['network'] as const,
  logs: (query: LogsQuery) => ['logs', query] as const,
  actions: ['actions'] as const,
  run: (id: string) => ['actions', 'run', id] as const,
  approvals: ['approvals'] as const,
  assistant: ['assistant'] as const,
  agents: ['agents'] as const,
};

export function useSession() {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: apiClient.getSession,
    staleTime: Infinity,
    retry: false,
  });
}

/** Server health and mode. Fetching it also tells the client whether the server runs in demo or live mode. */
export function useHealth() {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: () => apiClient.getHealth(),
    staleTime: 60_000,
    retry: false,
  });
}

export function useOverview() {
  return useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => apiClient.getOverview(),
    staleTime: 15_000,
  });
}

export function useHosts() {
  return useQuery({
    queryKey: queryKeys.hosts,
    queryFn: () => apiClient.getHosts(),
    staleTime: 15_000,
  });
}

export function useHostDetail(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.host(id ?? ''),
    queryFn: () => apiClient.getHostDetail(id ?? ''),
    enabled: Boolean(id),
    staleTime: 15_000,
  });
}

export function useHostInventory(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['hosts', id ?? '', 'inventory'],
    queryFn: () => apiClient.getHostInventory(id ?? ''),
    enabled: Boolean(id) && enabled,
    staleTime: 60_000,
  });
}

export function useServices() {
  return useQuery({
    queryKey: queryKeys.services,
    queryFn: () => apiClient.getServices(),
    staleTime: 15_000,
  });
}

/** Fleet map applications, resolved. Shares the `apps` prefix so app changes refresh both. */
export function useFleetApps(enabled = true) {
  return useQuery({
    queryKey: [...queryKeys.apps, 'fleet'],
    queryFn: () => apiClient.getFleetApps(),
    staleTime: 15_000,
    enabled,
  });
}

export function useApps() {
  return useQuery({
    queryKey: queryKeys.apps,
    queryFn: () => apiClient.getApps(),
    staleTime: 15_000,
  });
}

export function useMonitors() {
  return useQuery({
    queryKey: queryKeys.monitors,
    queryFn: () => apiClient.getMonitors(),
    staleTime: 15_000,
  });
}

/** One metric over a chosen range. SSE refreshes it as new samples land (see useKeepwatchEvents). */
export function useMetricRange(id: string, metric: HistoryMetric, range: HistoryRange) {
  return useQuery({
    queryKey: queryKeys.metrics(id, metric, range),
    queryFn: () => apiClient.getMetrics(id, metric, range),
    enabled: Boolean(id),
    staleTime: 60_000,
  });
}

/** Range series change at most once a minute, so SSE refreshes them no more often than this. */
const METRICS_REFRESH_MS = 60_000;

export function useBackups() {
  return useQuery({
    queryKey: queryKeys.backups,
    queryFn: () => apiClient.getBackups(),
    staleTime: 15_000,
  });
}

export function useSecurity() {
  return useQuery({
    queryKey: queryKeys.security,
    queryFn: apiClient.getSecurity,
    refetchInterval: (query) => (query.state.data?.running ? 30_000 : false),
  });
}

export function useSecurityScan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: apiClient.scanSecurity,
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.security }),
  });
}

export function useFindings() {
  return useQuery({
    queryKey: queryKeys.findings,
    queryFn: () => apiClient.getFindings(),
    staleTime: 15_000,
  });
}

export function useMutes() {
  return useQuery({ queryKey: queryKeys.mutes, queryFn: () => apiClient.getMutes(), staleTime: 15_000 });
}

/** What a mute changes: findings, mutes, hosts (and each host page) and the overview. */
const muteKeys = [queryKeys.findings, queryKeys.mutes, queryKeys.overview, queryKeys.hosts];

/**
 * Refetches when the next mute ends, so its findings come back on an open page. The browser demo has no server to
 * say so; with a server this is a harmless second nudge after its event. Mount once.
 */
export function useMuteExpiry() {
  const qc = useQueryClient();
  const mutes = useMutes().data?.mutes;
  useEffect(
    () =>
      scheduleMuteRefresh(mutes ?? [], () => {
        for (const queryKey of muteKeys) void qc.invalidateQueries({ queryKey });
      }),
    [mutes, qc],
  );
}

/** Mute or unmute: findings, hosts and the overview all change. */
function useMuteChange<T>(change: (input: T) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: change,
    onSuccess: () => {
      for (const queryKey of muteKeys) void qc.invalidateQueries({ queryKey });
    },
  });
}

export function useMute() {
  return useMuteChange((input: MuteInput) => apiClient.mute(input));
}

export function useUnmute() {
  return useMuteChange((id: string) => apiClient.unmute(id));
}

export function useCollectors() {
  return useQuery({
    queryKey: queryKeys.collectors,
    queryFn: () => apiClient.getCollectors(),
    staleTime: 15_000,
  });
}

export function useNetwork(options?: { enabled?: boolean }) {
  return useQuery({
    enabled: options?.enabled ?? true,
    queryKey: queryKeys.network,
    queryFn: () => networkApiClient.getNetwork(),
    staleTime: 15_000,
  });
}

export function useProbeNetwork() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => networkApiClient.probeNetwork(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.network });
    },
  });
}

export function useLogs(query: LogsQuery = {}, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: queryKeys.logs(query),
    queryFn: () => networkApiClient.getLogs(query),
    enabled: options?.enabled ?? true,
    staleTime: 10_000,
  });
}

/** The Fleet map document as written (for editing). Not in the browser-only demo, which has nothing to save to. */
export function useInventory(enabled = true) {
  return useQuery({
    queryKey: ['inventory'],
    queryFn: () => fetchJson<InventoryState>('/api/inventory'),
    enabled: enabled && !isBrowserDemo(),
    refetchOnWindowFocus: false,
  });
}

/**
 * Edits the Fleet map document from outside the map and saves it as a new revision. With `base` (an editor, which
 * shows the document as it opened it), the change applies to that revision, so a save made meanwhile is a conflict
 * rather than silently overwritten; without it (a one-click change), to the latest. Either way the server refuses
 * it when someone saved in between; read again and retry.
 */
export function useEditInventory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      change,
      message,
      base,
    }: {
      change: (doc: FleetInventory) => FleetInventory;
      message: string;
      base?: InventoryState;
    }) => {
      const current = base ?? (await fetchJson<InventoryState>('/api/inventory'));
      if (!current.editable) throw Error('Configure an owner login to edit inventory.');
      return fetchJson<InventoryState>('/api/inventory', {
        method: 'POST',
        body: JSON.stringify(inventoryEdit(current, change, message)),
      });
    },
    onSuccess: (result) => {
      qc.setQueryData(['inventory'], result);
      void qc.invalidateQueries({ queryKey: queryKeys.apps });
    },
  });
}

export function usePatchApp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: PatchAppInput }) => apiClient.patchApp(id, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.apps });
    },
  });
}

export function useCreateApp() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAppInput) => apiClient.createApp(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.apps });
    },
  });
}

export function useAcceptSuggestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.acceptSuggestion(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.apps });
    },
  });
}

export function useIgnoreSuggestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiClient.ignoreSuggestion(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.apps });
    },
  });
}

export function useActions() {
  return useQuery({ queryKey: queryKeys.actions, queryFn: () => actionsApi.getActions(), staleTime: 10_000 });
}

/** One run, polled every 2 s while it runs or waits (capped, see runPollInterval); SSE `actions` also refreshes it. */
export function useRun(id: string | null) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.run(id ?? ''),
    queryFn: () => actionsApi.getRun(id ?? ''),
    enabled: Boolean(id),
    refetchInterval: (q) => runPollInterval(q.state.data, q.state.dataUpdateCount),
  });
  const status = query.data?.status;
  const runbookId = query.data?.runbookId;
  useEffect(() => {
    if (!status) return;
    void qc.invalidateQueries({ queryKey: queryKeys.actions, exact: true });
    // A finished cloud sync changes the switch, the off-site count and Jobs (SSE does this too when a server runs).
    if (runbookId === 'cloud-backup' && !isRunActive({ status })) {
      for (const queryKey of [queryKeys.backups, queryKeys.hosts, queryKeys.overview]) {
        void qc.invalidateQueries({ queryKey });
      }
    }
  }, [status, runbookId, qc]);
  return query;
}

export function usePlanAction() {
  return useMutation({ mutationFn: (input: PlanRequest) => actionsApi.plan(input) });
}

export function useRunPlan() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (planId: string) => actionsApi.run(planId),
    onSuccess: (run) => {
      qc.setQueryData(queryKeys.run(run.id), run);
      void qc.invalidateQueries({ queryKey: queryKeys.actions, exact: true });
    },
  });
}

export function useRunControl() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, verb }: { id: string; verb: 'rollback' | 'cancel' | 'release' }) => actionsApi[verb](id),
    onSuccess: (run) => {
      qc.setQueryData(queryKeys.run(run.id), run);
      void qc.invalidateQueries({ queryKey: queryKeys.actions, exact: true });
    },
  });
}

export function useApprovals() {
  return useQuery({ queryKey: queryKeys.approvals, queryFn: () => actionsApi.getApprovals(), staleTime: 10_000 });
}

export function useDecideApproval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'deny' }) => actionsApi.decide(id, decision),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.approvals });
      void qc.invalidateQueries({ queryKey: queryKeys.assistant });
      void qc.invalidateQueries({ queryKey: queryKeys.actions, exact: true });
    },
  });
}

export function useAssistant() {
  return useQuery({ queryKey: queryKeys.assistant, queryFn: () => actionsApi.getAssistant(), staleTime: 10_000 });
}

export function useSetTool() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, enabled }: { name: string; enabled: boolean }) => actionsApi.setTool(name, enabled),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.assistant });
    },
  });
}

export function useAgents() {
  return useQuery({ queryKey: queryKeys.agents, queryFn: () => actionsApi.getAgents(), staleTime: 15_000 });
}

/** Subscribes to /api/events SSE whenever a server answers (live or server demo mode) and invalidates queries. */
export function useKeepwatchEvents(enabled: boolean): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;

    const es = new EventSource('/api/events');
    const metricsDue = throttle(METRICS_REFRESH_MS);
    const refreshMetrics = () => {
      if (metricsDue()) void qc.invalidateQueries({ queryKey: ['metrics'] });
    };
    const handleMessage = (ev: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(ev.data) as KeepwatchEvent;
        if (parsed.type === 'collector') {
          void qc.invalidateQueries({ queryKey: queryKeys.collectors });
          return;
        }
        if (parsed.type === 'snapshot') {
          void qc.invalidateQueries({ queryKey: queryKeys.overview });
          for (const key of parsed.changed) {
            if (key === 'hosts') {
              void qc.invalidateQueries({ queryKey: queryKeys.hosts });
              refreshMetrics();
            } else if (key === 'services') {
              void qc.invalidateQueries({ queryKey: queryKeys.services });
            } else if (key === 'apps') {
              void qc.invalidateQueries({ queryKey: queryKeys.apps });
            } else if (key === 'monitors') {
              void qc.invalidateQueries({ queryKey: queryKeys.monitors });
              refreshMetrics();
            } else if (key === 'backups') {
              void qc.invalidateQueries({ queryKey: queryKeys.backups });
            } else if (key === 'security') {
              void qc.invalidateQueries({ queryKey: queryKeys.security });
            } else if (key === 'findings') {
              void qc.invalidateQueries({ queryKey: queryKeys.findings });
              void qc.invalidateQueries({ queryKey: queryKeys.mutes });
            } else if (key === 'collectors') {
              void qc.invalidateQueries({ queryKey: queryKeys.collectors });
            } else if (key === 'network') {
              void qc.invalidateQueries({ queryKey: queryKeys.network });
            } else if (key === 'logs') {
              void qc.invalidateQueries({ queryKey: ['logs'] });
            } else if (key === 'actions') {
              void qc.invalidateQueries({ queryKey: queryKeys.actions });
              void qc.invalidateQueries({ queryKey: queryKeys.approvals });
            } else if (key === 'assistant') {
              void qc.invalidateQueries({ queryKey: queryKeys.assistant });
              void qc.invalidateQueries({ queryKey: queryKeys.approvals });
            } else if (key === 'agents') {
              void qc.invalidateQueries({ queryKey: queryKeys.agents });
            }
          }
        }
      } catch {
        // Ignore malformed SSE payloads
      }
    };

    es.addEventListener('message', handleMessage);
    es.addEventListener('snapshot', handleMessage);
    es.addEventListener('collector', handleMessage);
    es.onerror = () => {
      // EventSource hides HTTP status codes, so check whether a reconnect failed due to sign-out.
      void apiClient.checkSession().catch(() => undefined);
    };

    return () => {
      es.close();
    };
  }, [enabled, qc]);
}
