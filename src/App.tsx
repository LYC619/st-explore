import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createBrowserRouter, createRoutesFromElements, RouterProvider, Route, Navigate } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import { lazy, useState } from "react";
import { VaultGate } from "@/components/vault/VaultGate";
import { MigrationNotice } from "@/components/MigrationNotice";
import { ThemeSync } from "@/components/ThemeSync";
import { AppLayout } from "@/components/AppLayout";
import { THEME_KEYS, DEFAULT_THEME } from "@/lib/theme";
import { RoleplayWorkspace } from '@/components/roleplay/RoleplayWorkspace';
import { ApiConfigSyncObserver } from '@/components/ai-tools/ApiConfigSyncObserver';
import { CloudCapsuleObserver } from '@/components/tools/CloudCapsuleObserver';
import { RouteErrorBoundary } from '@/components/AppErrorBoundary';

// 路由级代码分割：每个页面单独打包，首屏只加载首页所需 chunk。
// 页面按访问加载；避免启动时解析所有编辑器和大型依赖。
const PAGE_LOADERS = {
  home: () => import("./pages/Home"),
  chats: () => import("./pages/ChatHub"),
  index: () => import("./pages/Index"),
  tools: () => import("./pages/Tools"),
  library: () => import("./pages/Library"),
  character: () => import("./pages/CharacterPage"),
  story: () => import("./pages/StoryWorkspace"),
  settings: () => import("./pages/SettingsPage"),
  worldbook: () => import("./pages/WorldBook"),
  assets: () => import("./pages/AssetLibrary"),
  cardViewer: () => import("./pages/CardViewer"),
  preset: () => import("./pages/Preset"),
  presets: () => import("./pages/PresetLibrary"),
  regex: () => import("./pages/RegexTool"),
  beautify: () => import("./pages/Beautify"),
  notFound: () => import("./pages/NotFound"),
};

const Home = lazy(PAGE_LOADERS.home);
const ChatHub = lazy(PAGE_LOADERS.chats);
const GalPlay = lazy(() => import('./pages/GalPlay'));
const WorldPlay = lazy(() => import('./pages/WorldPlay'));
const Index = lazy(PAGE_LOADERS.index);
const Tools = lazy(PAGE_LOADERS.tools);
const Library = lazy(PAGE_LOADERS.library);
const CharacterPage = lazy(PAGE_LOADERS.character);
const StoryWorkspace = lazy(PAGE_LOADERS.story);
const SettingsPage = lazy(PAGE_LOADERS.settings);
const WorldBook = lazy(PAGE_LOADERS.worldbook);
const AssetLibrary = lazy(PAGE_LOADERS.assets);
const CardViewer = lazy(PAGE_LOADERS.cardViewer);
const Preset = lazy(PAGE_LOADERS.preset);
const PresetLibrary = lazy(PAGE_LOADERS.presets);
const PresetDetail = lazy(() => import("./pages/PresetDetail"));
const RegexTool = lazy(PAGE_LOADERS.regex);
const Beautify = lazy(PAGE_LOADERS.beautify);
const NotFound = lazy(PAGE_LOADERS.notFound);
const App = () => {
  // Data-router blockers let the live editor finish its save before Back/search/navigation.
  const [router] = useState(() => createBrowserRouter(createRoutesFromElements(<Route element={<RoleplayWorkspace />} errorElement={<RouteErrorBoundary />}>
    <Route path="/play/:id" element={null} />
    <Route path="/worlds" element={<WorldPlay />} />
    <Route path="/worlds/:id" element={<WorldPlay />} />
    <Route path="/gal/:id" element={<GalPlay />} />
    <Route element={<AppLayout />}>
      <Route errorElement={<RouteErrorBoundary />}>
      <Route path="/" element={<Home />} />
      <Route path="/play" element={<ChatHub />} />
      <Route path="/chats" element={<Navigate to="/play" replace />} />
      <Route path="/library" element={<Library />} />
      <Route path="/character/:id" element={<CharacterPage />} />
      <Route path="/story/:id" element={<StoryWorkspace />} />
      <Route path="/tools" element={<Tools />} />
      <Route path="/chat" element={<Index />} />
      <Route path="/assets" element={<AssetLibrary />} />
      <Route path="/worldbook" element={<WorldBook />} />
      <Route path="/card-viewer" element={<CardViewer />} />
      <Route path="/preset" element={<Preset />} />
      <Route path="/presets" element={<PresetLibrary />} />
      <Route path="/presets/:id" element={<PresetDetail />} />
      <Route path="/regex" element={<RegexTool />} />
      <Route path="/beautify" element={<Beautify />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/ai-tools" element={<Navigate to="/settings" replace />} />
      <Route path="*" element={<NotFound />} />
      </Route>
    </Route>
  </Route>)));
  return (
  <ThemeProvider
    attribute="data-theme"
    themes={[...THEME_KEYS]}
    defaultTheme={DEFAULT_THEME}
    enableSystem={false}
    storageKey="ste-theme"
  >
    <ThemeSync />
    <TooltipProvider>
      {/*
        两个 Toaster 是故意的，别当死代码删（阶段 E4 核过）：
        - <Toaster />：业务提示，全项目经 @/hooks/use-toast 走这里
        - <Sonner />：Service Worker 的「新版本可用」提示。唯一调用方是
          lib/register-sw.ts 里直接 `import { toast } from 'sonner'`，不经 hook，
          所以 grep use-toast 会以为它零调用。删了网页版的更新提示会静默消失，且不报错。
      */}
      <Toaster />
      <Sonner />
      <ApiConfigSyncObserver />
      <CloudCapsuleObserver />
      <VaultGate>
        <MigrationNotice>
        <RouterProvider router={router} />
      </MigrationNotice>
      </VaultGate>
    </TooltipProvider>
  </ThemeProvider>
  );
};

export default App;
