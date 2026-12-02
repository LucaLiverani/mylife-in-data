import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom';
import { lazy, Suspense } from 'react';
import { RouteErrorBoundary } from '@/components/RouteErrorBoundary';
import { Nav } from '@/components/Nav';
import { Footer } from '@/components/Footer';
import { routeLoaders } from '@/lib/prefetch';

const Home    = lazy(routeLoaders['/']);
const Spotify = lazy(routeLoaders['/spotify']);
const YouTube = lazy(routeLoaders['/youtube']);
const Google  = lazy(routeLoaders['/google']);
const Maps    = lazy(routeLoaders['/maps']);
const Now     = lazy(routeLoaders['/now']);
const System  = lazy(routeLoaders['/system']);

function PageFallback() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center text-signal-white">
      <p className="font-mono text-sm uppercase tracking-wider text-signal-white/60">Loading…</p>
    </div>
  );
}

function AppRoutes() {
  const location = useLocation();
  return (
    <RouteErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<PageFallback />}>
        <Routes>
          <Route path="/"        element={<Home />} />
          <Route path="/spotify" element={<Spotify />} />
          <Route path="/youtube" element={<YouTube />} />
          <Route path="/google"  element={<Google />} />
          <Route path="/maps"    element={<Maps />} />
          <Route path="/now"     element={<Now />} />
          <Route path="/system"  element={<System />} />
        </Routes>
      </Suspense>
    </RouteErrorBoundary>
  );
}

function App() {
  return (
    <BrowserRouter>
      <div className="flex min-h-screen flex-col">
        <Nav />
        <div className="flex-1">
          <AppRoutes />
        </div>
        <Footer />
      </div>
    </BrowserRouter>
  );
}

export default App;
