import { lazy, Suspense, useEffect, useRef } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { startPage } from './startPage';
import Login from './pages/Login';
import RoomPage from './pages/Room';
import AdminDashboard from './pages/AdminDashboard';
import Hub from './pages/Hub';
import CollabAdmin from './pages/CollabAdmin';
import ExamEntry from './pages/ExamEntry';
import ImportProject from './pages/ImportProject';
import { DialogProvider } from './contexts/DialogContext';
import { ToastProvider } from './contexts/ToastContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { MotionConfig } from 'framer-motion';
import SkipLink from './components/ui/SkipLink';
import RouteA11y from './components/RouteA11y';
import ServerWakeBanner from './components/ServerWakeBanner';

// The editor pages pull in Monaco (several MB), so they load on demand
const IDELayout = lazy(() => import('./components/IDELayout'));
const AdminMonitor = lazy(() => import('./pages/AdminMonitor'));
const ContestsHome = lazy(() => import('./pages/ContestsHome'));
const ContestManage = lazy(() => import('./pages/ContestManage'));
const ContestMonitor = lazy(() => import('./pages/ContestMonitor'));
const ContestArena = lazy(() => import('./pages/ContestArena'));

const PrivateRoute = ({ children }: { children: React.ReactNode }) => {
  const isAuthenticated = !!localStorage.getItem('token');
  return isAuthenticated ? <>{children}</> : <Navigate to="/login" />;
};

// Starts every page opened from inside the app; main.tsx has started the first one already
function StartPage() {
  const { pathname } = useLocation();
  const started = useRef(pathname);
  useEffect(() => {
    if (started.current === pathname) return;
    started.current = pathname;
    startPage(pathname);
  }, [pathname]);
  return null;
}

function App() {
  return (
    <ThemeProvider>
    <MotionConfig reducedMotion="user">
      <ToastProvider>
      <DialogProvider>
      <Router>
        <StartPage />
        <SkipLink />
        <RouteA11y />
        <ServerWakeBanner />
        <Suspense fallback={<div role="status" className="flex h-full items-center justify-center bg-canvas text-sm text-fg-3">Loading…</div>}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route
            path="/"
            element={<Hub />}
          />
          <Route
            path="/collab"
            element={<PrivateRoute><RoomPage /></PrivateRoute>}
          />
          <Route
            path="/take-exam"
            element={<PrivateRoute><ExamEntry /></PrivateRoute>}
          />
          <Route
            path="/import"
            element={<PrivateRoute><ImportProject /></PrivateRoute>}
          />
          <Route
            path="/room/:roomId"
            element={<PrivateRoute><IDELayout /></PrivateRoute>}
          />
          <Route
            path="/admin"
            element={<PrivateRoute><AdminDashboard /></PrivateRoute>}
          />
          <Route
            path="/exam/:examId/monitor"
            element={<PrivateRoute><AdminMonitor /></PrivateRoute>}
          />
          <Route
            path="/e/:roomId"
            element={<PrivateRoute><IDELayout isExamMode /></PrivateRoute>}
          />
          <Route
            path="/collab-admin/:roomId"
            element={<PrivateRoute><CollabAdmin /></PrivateRoute>}
          />
          <Route
            path="/contests"
            element={<PrivateRoute><ContestsHome /></PrivateRoute>}
          />
          <Route
            path="/contests/:id/manage"
            element={<PrivateRoute><ContestManage /></PrivateRoute>}
          />
          <Route
            path="/contests/:id/monitor"
            element={<PrivateRoute><ContestMonitor /></PrivateRoute>}
          />
          <Route
            path="/c/:code"
            element={<PrivateRoute><ContestArena /></PrivateRoute>}
          />
        </Routes>
        </Suspense>
      </Router>
      </DialogProvider>
      </ToastProvider>
    </MotionConfig>
    </ThemeProvider>
  );
}

export default App;
