// OWNER: foundation (core). Route table. Add new routes here only by coordinating via ARCHITECTURE.md.
import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { Shell, PageFallback } from '@/components/Shell';
import { TabRoute } from '@/components/tabs';
import { RequireAuth, RedirectIfAuthed } from '@/components/RequireAuth';
import Login from '@/pages/Login';
import { ExternalReturnPrompt } from '@/external/ReturnPrompt';

const Library = lazy(() => import('@/pages/Library'));
const ItemDetail = lazy(() => import('@/pages/ItemDetail'));
const Collections = lazy(() => import('@/pages/Collections'));
const Settings = lazy(() => import('@/pages/Settings'));
const Diagnostics = lazy(() => import('@/pages/Diagnostics'));
const VideoPlayer = lazy(() => import('@/player/VideoPlayer'));
const RequestsPage = lazy(() => import('@/arr/RequestsPage'));

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<RedirectIfAuthed />}>
            <Route path="/login" element={<Login />} />
          </Route>

          <Route element={<RequireAuth />}>
            {/* Full-screen routes (no tab bar) */}
            <Route
              path="/watch/:id"
              element={
                <Suspense fallback={<PageFallback />}>
                  <VideoPlayer />
                </Suspense>
              }
            />

            {/* Routes inside the app shell. The four tab paths (/, /search, /music/*, /downloads) render <TabRoute/>
                (nothing): their screens live in the Shell's swipe pager (components/tabs.ts TAB_SCREENS), kept alive. */}
            <Route element={<Shell />}>
              <Route index element={<TabRoute />} />
              <Route path="/library/:id" element={<Library />} />
              <Route path="/item/:id" element={<ItemDetail />} />
              <Route path="/collection/:id" element={<ItemDetail />} />
              <Route path="/collections" element={<Collections />} />
              <Route path="/search" element={<TabRoute />} />
              <Route path="/settings" element={<Settings />} />
              <Route
                path="/settings/diagnostics"
                element={
                  <Suspense fallback={<PageFallback />}>
                    <Diagnostics />
                  </Suspense>
                }
              />
              <Route path="/music/*" element={<TabRoute />} />
              <Route path="/downloads" element={<TabRoute />} />
              <Route path="/requests" element={<RequestsPage />} />
            </Route>
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        <ExternalReturnPrompt />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
