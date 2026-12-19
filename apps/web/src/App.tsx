import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentType, lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { ApiError, isForcedDemo } from './api/client';
import { useSession } from './api/queries';
import { DemoBanner } from './components/DemoBanner';
import { Hoot } from './components/Hoot';
import { UpdateReady } from './components/UpdateReady';
import { AppProvider } from './context/AppContext';
import { LoginPage, LoginSurface } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { lazyPageLoaded } from './pwa/register';

/** A page whose code loads on first visit. Loading clears the one-time reload after a failed load (register.ts). */
function page(load: () => Promise<ComponentType>) {
  return lazy(async () => {
    const Page = await load();
    lazyPageLoaded();
    return { default: Page };
  });
}

const AgentsPage = page(() => import('./pages/AgentsPage').then((m) => m.AgentsPage));
const ActionsPage = page(() => import('./pages/ActionsPage').then((m) => m.ActionsPage));
const AppsPage = page(() => import('./pages/AppsPage').then((m) => m.AppsPage));
const ApplicationPage = page(() => import('./pages/ApplicationPage').then((m) => m.ApplicationPage));
const ApplicationsPage = page(() => import('./pages/ApplicationPage').then((m) => m.ApplicationsPage));
const AssistantPage = page(() => import('./pages/AssistantPage').then((m) => m.AssistantPage));
const BackupsPage = page(() => import('./pages/BackupsPage').then((m) => m.BackupsPage));
const HostDetailPage = page(() => import('./pages/HostDetailPage').then((m) => m.HostDetailPage));
const HostsPage = page(() => import('./pages/HostsPage').then((m) => m.HostsPage));
const LogsPage = page(() => import('./pages/LogsPage').then((m) => m.LogsPage));
const MonitorsPage = page(() => import('./pages/MonitorsPage').then((m) => m.MonitorsPage));
const FleetPage = page(() => import('./pages/FleetPage').then((m) => m.FleetPage));
const NetworkPage = page(() => import('./pages/NetworkPage').then((m) => m.NetworkPage));
const SecurityPage = page(() => import('./pages/SecurityPage').then((m) => m.SecurityPage));
const ServicesPage = page(() => import('./pages/ServicesPage').then((m) => m.ServicesPage));
const SettingsPage = page(() => import('./pages/SettingsPage').then((m) => m.SettingsPage));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function AuthGate() {
  const { data, error, refetch } = useSession();
  if (data) {
    return (
      <AppProvider>
        <Suspense
          fallback={
            <div className="kw-loading" role="status">
              <Hoot mood="thinking" size={64} />
              Loading…
            </div>
          }
        >
          <Outlet />
        </Suspense>
      </AppProvider>
    );
  }
  const unavailable = error && !(error instanceof ApiError && error.status === 401);
  return (
    <LoginSurface>
      {unavailable ? (
        <div className="tile login-card">
          <Hoot mood="concerned" size={96} />
          <p>Could not check your session.</p>
          <button className="btn primary" type="button" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      ) : (
        <Hoot mood="sleepy" size={96} />
      )}
    </LoginSurface>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter basename={import.meta.env.BASE_URL}>
        <DemoBanner />
        <UpdateReady />
        <Routes>
          <Route path="/login" element={isForcedDemo() ? <Navigate to="/" replace /> : <LoginPage />} />
          <Route element={<AuthGate />}>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/apps" element={<AppsPage />} />
            <Route path="/applications" element={<ApplicationsPage />} />
            <Route path="/applications/:id" element={<ApplicationPage />} />
            <Route path="/hosts" element={<HostsPage />} />
            <Route path="/hosts/:id" element={<HostDetailPage />} />
            <Route path="/security" element={<SecurityPage />} />
            <Route path="/services" element={<ServicesPage />} />
            <Route path="/monitors" element={<MonitorsPage />} />
            <Route path="/backups" element={<BackupsPage />} />
            <Route path="/settings" element={<SettingsPage />} />

            <Route path="/fleet" element={<FleetPage />} />
            <Route path="/network" element={<NetworkPage />} />
            <Route path="/logs" element={<LogsPage />} />
            <Route path="/actions" element={<ActionsPage />} />
            <Route path="/agents" element={<AgentsPage />} />
            <Route path="/assistant" element={<AssistantPage />} />

            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
