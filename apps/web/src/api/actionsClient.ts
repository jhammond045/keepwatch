import type { ActionRoutes, RunbookId } from '@keepwatch/shared';
import { ApiError, fetchJson, getDemoSet, withFallback } from './client';
import {
  cancelDemoRun,
  DemoActionError,
  decideDemoApproval,
  getDemoActions,
  getDemoAgents,
  getDemoApprovals,
  getDemoAssistant,
  getDemoRun,
  planDemoAction,
  rollbackDemoRun,
  runDemoPlan,
  setDemoTool,
} from './demoActions';

export interface PlanRequest {
  runbookId: RunbookId;
  hostId: string;
  params: Record<string, string | number | string[]>;
}

const post = <T>(url: string, body?: unknown) =>
  fetchJson<T>(url, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

/** Short text for a failed action call: the server's own message when it sent one. */
export function actionErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.detail) return error.detail;
    if (error.status === 403) return 'Actions are off';
    if (error.status === 409) return 'Plan expired or busy';
    if (error.status === 501) return 'Not built yet';
    return 'Something went wrong';
  }
  if (error instanceof DemoActionError) return error.message;
  return 'Something went wrong';
}

/** Phase 3–4 routes: actions, approvals, assistant, agents. Falls back to browser demo handlers like apiClient. */
export const actionsApi = {
  getActions(): Promise<ActionRoutes['GET /api/actions']> {
    return withFallback(
      () => fetchJson('/api/actions'),
      () => getDemoActions(getDemoSet()),
    );
  },

  plan(input: PlanRequest): Promise<ActionRoutes['POST /api/actions/plan']> {
    return withFallback(
      () => post('/api/actions/plan', input),
      () => planDemoAction(getDemoSet(), input),
    );
  },

  run(planId: string): Promise<ActionRoutes['POST /api/actions/run']> {
    return withFallback(
      () => post('/api/actions/run', { planId }),
      () => runDemoPlan(getDemoSet(), planId),
    );
  },

  getRun(id: string): Promise<ActionRoutes['GET /api/actions/runs/:id']> {
    return withFallback(
      () => fetchJson(`/api/actions/runs/${enc(id)}`),
      () => getDemoRun(getDemoSet(), id),
    );
  },

  rollback(id: string): Promise<ActionRoutes['POST /api/actions/runs/:id/rollback']> {
    return withFallback(
      () => post(`/api/actions/runs/${enc(id)}/rollback`),
      () => rollbackDemoRun(getDemoSet(), id),
    );
  },

  cancel(id: string): Promise<ActionRoutes['POST /api/actions/runs/:id/cancel']> {
    return withFallback(
      () => post(`/api/actions/runs/${enc(id)}/cancel`),
      () => cancelDemoRun(getDemoSet(), id),
    );
  },

  /** Live only: demo runs never hold a host. */
  release(id: string): Promise<ActionRoutes['POST /api/actions/runs/:id/release']> {
    return withFallback(
      () => post(`/api/actions/runs/${enc(id)}/release`),
      () => getDemoRun(getDemoSet(), id),
    );
  },

  getApprovals(): Promise<ActionRoutes['GET /api/approvals']> {
    return withFallback(
      () => fetchJson('/api/approvals'),
      () => getDemoApprovals(getDemoSet()),
    );
  },

  decide(id: string, decision: 'approve' | 'deny'): Promise<ActionRoutes['POST /api/approvals/:id']> {
    return withFallback(
      () => post(`/api/approvals/${enc(id)}`, { decision }),
      () => decideDemoApproval(getDemoSet(), id, decision),
    );
  },

  getAssistant(): Promise<ActionRoutes['GET /api/assistant']> {
    return withFallback(
      () => fetchJson('/api/assistant'),
      () => getDemoAssistant(getDemoSet()),
    );
  },

  setTool(name: string, enabled: boolean): Promise<ActionRoutes['PATCH /api/assistant/tools/:name']> {
    return withFallback(
      () => fetchJson(`/api/assistant/tools/${enc(name)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
      () => setDemoTool(getDemoSet(), name, enabled),
    );
  },

  getAgents(): Promise<ActionRoutes['GET /api/agents']> {
    return withFallback(
      () => fetchJson('/api/agents'),
      () => getDemoAgents(getDemoSet()),
    );
  },
};
