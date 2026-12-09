import React, { Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { Activity } from 'lucide-react';
import { navigationRegistry } from '../../../../app/navigation/navigation-registry';
import { moduleRegistry } from '../../../../app/routes/module-registry';
import { lazyWithRetry, SuspenseFallback } from '../../../../app/routes/lazy-loading';

const AiOperationsPage = lazyWithRetry(() =>
  import('./ai-operations-page').then((m) => ({ default: m.AiOperationsPage })),
);

export const AiOperationsSubRouter: React.FC = () => (
  <Suspense fallback={<SuspenseFallback label="Loading Kynergy AI Operations..." />}>
    <Routes>
      <Route path="/" element={<AiOperationsPage />} />
      <Route path="*" element={<AiOperationsPage />} />
    </Routes>
  </Suspense>
);

AiOperationsSubRouter.displayName = 'AiOperationsSubRouter';

moduleRegistry.register({
  id: 'ai-operations',
  prefix: '/admin/ai-operations',
  title: 'Kynergy AI Operations',
  isProtected: true,
  requiredPermissions: ['ai.conversations.audit'],
  component: AiOperationsSubRouter,
});

navigationRegistry.register({
  id: 'ai-operations',
  label: 'AI Operations',
  path: '/admin/ai-operations',
  icon: Activity,
  order: 55,
  section: 'admin',
  requiredPermissions: ['ai.conversations.audit'],
});
