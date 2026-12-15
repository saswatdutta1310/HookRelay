import { useCallback, useEffect, useState } from 'react';
import App from './App';
import { getStoredApiKey } from './api/authStorage';
import { USE_MOCK } from './api/client';
import { LandingPage } from './components/LandingPage';

function isConsoleUrl(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.location.pathname.startsWith('/console')) return true;
  const params = new URLSearchParams(window.location.search);
  return params.get('console') === '1';
}

export function RootApp() {
  const [hasSession, setHasSession] = useState<boolean>(
    () => getStoredApiKey(USE_MOCK) !== null,
  );
  const [showConsole, setShowConsole] = useState<boolean>(
    () => isConsoleUrl() || getStoredApiKey(USE_MOCK) !== null,
  );

  useEffect(() => {
    const onPopState = () => {
      setHasSession(getStoredApiKey(USE_MOCK) !== null);
      setShowConsole(isConsoleUrl() || getStoredApiKey(USE_MOCK) !== null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleOpenConsole = useCallback(() => {
    if (!window.location.pathname.startsWith('/console')) {
      window.history.pushState(null, '', '/console');
    }
    setShowConsole(true);
    window.scrollTo({ top: 0 });
  }, []);

  const handleBackToOverview = useCallback(() => {
    if (window.location.pathname !== '/') {
      window.history.pushState(null, '', '/');
    }
    setShowConsole(false);
    window.scrollTo({ top: 0 });
  }, []);

  if (showConsole) {
    return <App onBackToOverview={handleBackToOverview} />;
  }

  return <LandingPage onOpenConsole={handleOpenConsole} hasSession={hasSession} />;
}

export default RootApp;
