import type { DemoSet } from '@keepwatch/fixtures';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  type DemoSource,
  getDemoSet,
  getDemoSource,
  getRuntimeMode,
  type RuntimeMode,
  setDemoSet as setClientDemoSet,
  subscribeMode,
} from '../api/client';
import { useHealth, useKeepwatchEvents } from '../api/queries';
import type { IconName } from '../lib/format';
import { syncThemeColor } from '../pwa/register';

export interface ToastMessage {
  id: number;
  icon: IconName;
  title: string;
  subtitle?: string;
}

interface AppContextValue {
  dark: boolean;
  setDark: (on: boolean) => void;
  reduced: boolean;
  setReduced: (on: boolean) => void;
  mode: RuntimeMode;
  /** Where demo data comes from (null in live mode). */
  demoSource: DemoSource | null;
  demoSet: DemoSet;
  toggleDemoSet: () => void;
  setDemoSet: (set: DemoSet) => void;
  toast: ToastMessage | null;
  showToast: (icon: IconName, title: string, subtitle?: string) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

function useAppearance(key: 'dark' | 'reduced') {
  const [active, setActive] = useState(() => {
    try {
      return localStorage.getItem(`keepwatch.${key}`) === 'true';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    document.documentElement.classList.toggle(key === 'dark' ? 'dark' : 'rm', active);
    if (key === 'dark') syncThemeColor(active);
    try {
      localStorage.setItem(`keepwatch.${key}`, String(active));
    } catch {
      /* Local preferences are optional. */
    }
  }, [active, key]);
  return [active, setActive] as const;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [dark, setDark] = useAppearance('dark');
  const [reduced, setReduced] = useAppearance('reduced');
  const qc = useQueryClient();
  const [mode, setMode] = useState<RuntimeMode>(() => getRuntimeMode());
  const [demoSource, setDemoSource] = useState<DemoSource | null>(() => getDemoSource());
  const [demoSet, setDemoSetState] = useState<DemoSet>(() => getDemoSet());
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const timerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);

  useHealth();
  useKeepwatchEvents(demoSource !== 'browser');

  useEffect(() => {
    return subscribeMode(() => {
      setMode(getRuntimeMode());
      setDemoSource(getDemoSource());
      setDemoSetState(getDemoSet());
    });
  }, []);

  const showToast = useCallback((icon: IconName, title: string, subtitle?: string) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, icon, title, subtitle });
    timerRef.current = window.setTimeout(() => {
      setToast(null);
      timerRef.current = null;
    }, 2400);
  }, []);

  const setDemoSet = useCallback(
    (next: DemoSet) => {
      void setClientDemoSet(next).then(
        () => {
          setDemoSetState(next);
          void qc.invalidateQueries();
        },
        () => showToast('alert', 'Could not switch demo'),
      );
    },
    [qc, showToast],
  );

  const toggleDemoSet = useCallback(() => {
    setDemoSet(demoSet === 'typical' ? 'incident' : 'typical');
  }, [demoSet, setDemoSet]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return (
    <AppContext.Provider
      value={{
        dark,
        setDark,
        reduced,
        setReduced,
        mode,
        demoSource,
        demoSet,
        toggleDemoSet,
        setDemoSet,
        toast,
        showToast,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useAppContext(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useAppContext must be used inside AppProvider');
  return ctx;
}
