# KYNERGY — Frontend Architecture Audit

## 1. Framework & Rendering Architecture

- **Core Stack**: React `18.3.1`, React DOM `18.3.1`, Vite `5.4.21` (`@vitejs/plugin-react` `4.7.0`), TypeScript `5.7.3`.
- **Entry HTML**: `apps/web/index.html` mounts `#root` (L18) and loads `/src/main.tsx` (L19) with Google Fonts `Inter` (L11).
- **Vite Configuration (`apps/web/vite.config.ts`)**:
  - Dev server on `localhost:4200` (L26–29), preview on `localhost:4300` (L31–34), build output to `../../dist/apps/web` (L58).
  - Path aliases map `@`, `@app`, `@modules`, `@shared`, and workspace packages `@kinergy-platform/ui`, `types`, `utils`, `config`, `validation`, `testing`, `core` (L39–54).
  - Runtime environment injected via `__CLIENT_ENV__` (L15–23).
- **Bootstrap (`apps/web/src/main.tsx:8-38`)**:
  1. Validates runtime config via `getAppConfig()` (`apps/web/src/app/config/app-config.ts:40`).
  2. Wires `setupAuthTransport(httpClient)` (L13).
  3. Conditionally initializes MSW (`initMsw()`) only when `import.meta.env.DEV` is true (L17–23).
  4. Renders `<React.StrictMode><AppProvider><AppRouter /></AppProvider></React.StrictMode>`.
- **Provider Stack (`apps/web/src/app/providers/app-provider.tsx:40-72`)**:
  - Nests 11 providers outermost-to-innermost: `RootErrorBoundaryProvider` -> `QueryProvider` -> `ThemeProvider` -> `SlotProvider` -> `NotificationProvider` -> `AuthProvider` -> `LocaleProvider` -> `FeatureFlagProvider` -> `RouterProvider` -> `NavigationProvider` -> `BreadcrumbProvider`.

---

## 2. Routing Structure

- **Router**: `RouterProvider` (`apps/web/src/app/providers/router-provider.tsx:8-10`) wraps React Router v6 `<BrowserRouter>` (`6.30.4`).
- **Hybrid Module Registry**: `ModuleRouteRegistry` / `moduleRegistry` (`apps/web/src/app/routes/module-registry.ts:25-73`) registers `ModuleRouteDefinition`s (`id`, `prefix`, `isProtected`, `requiredPermissions`, `component`).
- **Top-Level Router (`apps/web/src/app/routes/app-router.tsx:406-488`)**:
  - **Public Routes**: `<Route element={<PublicRoute />}>` -> `<Route element={<AuthLayout />}>` wrapping `/auth/*`.
  - **Protected Routes**: `<Route element={<ProtectedRoute />}>` -> `<Route element={<DashboardLayout />}>`, redirecting `/` -> `/dashboard`, `/attendance` -> `/gym/attendance`, and dynamically mapping `protectedModules` wrapped in `<RequirePermission>`, `<ErrorBoundary>`, and `<LazyView>`.
  - **404 Catch-all**: `<Route path="*" element={<NotFoundView />} />`.
- **Code Splitting**: `apps/web/src/app/routes/lazy-loading.tsx` provides `lazyWithRetry()` (single 500ms retry on chunk load failure), `SuspenseFallback` (`role="status"`), `LazyView`, and `withLazy`.

---

## 3. Authentication & Role-Based UI

- **In-Memory Token Store (`apps/web/src/shared/auth/auth-token-store.ts:12-75`)**:
  - Stores `accessToken` strictly in memory (never `localStorage`, `sessionStorage`, or JS-readable cookies) and emits `'login' | 'logout' | 'unauthorized'` events via `subscribe()`.
- **Refresh Flow & Concurrency Lock (`apps/web/src/shared/auth/auth-transport.ts:26-158`)**:
  - `acquireRefreshedToken()` uses an `isRefreshing` + `refreshPromise` single-flight lock to `POST ${baseUrl}/auth/refresh` with `credentials: 'same-origin'` (HttpOnly cookie). On 401/403, notifies `tokenStore.notifyUnauthorized()`.
  - `createResponseInterceptor()` intercepts 401 responses, skips `/auth/refresh` or `X-Retry-Attempt` requests, refreshes the token, and retries once with `Authorization: Bearer <newToken>` and `X-Retry-Attempt: 1`.
- **Auth State Machine (`apps/web/src/modules/auth/hooks/use-auth-state.ts:44-286`)**:
  - States: `'BOOTSTRAPPING' | 'AUTHENTICATED' | 'UNAUTHENTICATED' | 'AUTHENTICATION_ERROR'`.
  - On mount, runs `performSilentRefresh()` + `fetchCurrentUser()` (`GET /api/v1/auth/me`).
  - On `'unauthorized' | 'logout'`, cancels in-flight TanStack queries (`queryClient.cancelQueries()`), clears cache (`queryClient.clear()`), and transitions to `UNAUTHENTICATED`.
- **Route & Element Guards**:
  - `ProtectedRoute` (`apps/web/src/modules/auth/components/protected-route.tsx:25-69`): shows `SuspenseFallback` while bootstrapping, recovery UI on error, `<Navigate to="/auth/login?redirect=..." />` when unauthenticated, or `<Outlet />`.
  - `HasPermission` & `RequirePermission` (`apps/web/src/app/routes/permission-guard.tsx:21-119`): declarative UI/route guards rendering `<ForbiddenView />` (403) on denial.
  - `matchPermission()` / `matchRole()` (`apps/web/src/modules/auth/domain/permission-matcher.ts:26-247`): normalizes `:`/`.`, supports wildcards (`*`, `*:*:*`) and capability hierarchies.
  - `NavigationBuilder.build()` (`apps/web/src/app/navigation/navigation.builder.ts:21-70`): filters sidebar items by `requiredPermissions`, `requiredRoles`, and `requiredTenantFeatures`.

---

## 4. API Communication & Server-State Management

- **HTTP Client (`apps/web/src/shared/api/http-client.ts:58-430`)**:
  - Wraps native `fetch` (and `XMLHttpRequest` for `upload()` with progress).
  - Resolves `baseUrl` from `getAppConfig().apiBaseUrl`, deduplicates `/api/v1` prefixes in `buildUrl()`, injects `Bearer <token>` and `X-Tenant-ID`, runs request/response interceptors, and supports `AbortSignal`.
- **Error Normalization (`apps/web/src/shared/api/api-error.ts:117-210`)**:
  - Maps HTTP statuses and network failures to typed `ApiError` subclasses: `ValidationError` (400), `AuthenticationError` (401), `AuthorizationError` (403), `NotFoundError` (404), `ConflictError` (409), `RateLimitError` (429), `ServerError` (5xx), `NetworkError` (0), `RequestCanceledError`.
- **TanStack Query (`5.101.4`)**:
  - `createQueryClient()` (`apps/web/src/shared/query/query-client.factory.ts:10-51`): `staleTime: 5m`, `gcTime: 10m`, `refetchOnWindowFocus: false`, `refetchOnReconnect: true`, skips retries on 4xx, retries 5xx/network up to 3x with exponential backoff (max 30s), `mutations: { retry: false }`.
  - `createQueryKeyFactory()` (`apps/web/src/shared/query/query-key-factory.ts:25-39`): enforces hierarchical keys (`all`, `lists`, `list(filters)`, `details`, `detail(id)`).
  - `useStandardMutation()` (`apps/web/src/shared/api/mutation-pipeline.ts:97-265`): standardizes error normalization, query invalidation, opt-in optimistic updates with rollback (`optimistic-mutation.ts`), and toast notifications.
- **TanStack Table (`8.21.3`)**:
  - `DataTable` (`apps/web/src/shared/table/components/data-table.tsx:26-227`): uses `useReactTable` with `manualSorting: true` and `manualPagination: true`, rendering 4 explicit states (`DataTableError`, `DataTableSkeleton`, `DataTableEmpty`, populated table + `DataTablePagination`).
  - `useTableUrlState()` (`apps/web/src/shared/table/hooks/use-table-url-state.ts:31-323`): syncs `q`, `page`, `limit`, `sort`, and `filters` to `useSearchParams` with 300ms search debounce.

---

## 5. Local State, Forms & Design System

- **Local State Providers**:
  - `ThemeProvider` (`theme-provider.tsx:29-97`): `'light' | 'dark' | 'system'` persisted in `localStorage` (`kinergy_theme`), toggles `.light`/`.dark` on `<html>`.
  - `LocaleProvider` (`locale-provider.tsx:115-282`): `'en' | 'es'` per user, `t()`, `translateError()`, and native `Intl` formatters.
  - `NotificationProvider` (`notification-provider.tsx:137-385`): toast queue with 2500ms deduplication.
- **Forms & Validation**:
  - **React Hook Form `7.82.0`** + **Zod `3.25.76`** + **`@hookform/resolvers/zod` `3.10.0`**.
  - Example: `useLoginForm()` (`apps/web/src/modules/identity/authentication/hooks/use-login-form.ts:74-159`) binds `loginSchema` via `zodResolver(loginSchema)`, `mode: 'onTouched'`, and `isSubmittingRef` double-submit guard.
- **Design System (`packages/ui`)**:
  - Exports `components`, `contracts`, `primitives` (`cn`, `Slot`, `cva`, `FOCUS_RING_CLASSES`, `DISABLED_CLASSES`), and `tokens`.
  - Wraps Radix UI (`@radix-ui/react-dialog`, `@radix-ui/react-slot`) in custom shadcn/ui-style components (`Button`, `Dialog`, `StateView`).
  - **Design Tokens**: `packages/ui/src/tokens/tokens.config.ts` defines brand, neutral, semantic status, light, and dark color tokens; `apps/web/src/shared/styles/globals.css` defines `:root` and `.dark` CSS custom properties and `prefers-reduced-motion` rules; `apps/web/tailwind.config.js` binds Tailwind `colors` to `hsl(var(--...))`.

---

## 6. Error Handling, Accessibility & Testing

- **Error Boundaries**: `RootErrorBoundaryProvider` (app-wide) and `ErrorBoundary` (`apps/web/src/shared/ui/error-boundary.tsx:104-160`, per-module route in `AppRouter`).
- **4-State UI Contract**: `StateView` (`packages/ui/src/components/feedback/state-view.tsx:38-117`) and `DataTable` enforce Loading, Error (with retry), Empty, and Populated states.
- **Accessibility**: `jest-axe` (`11.0.0`) WCAG 2.2 AA audits in `packages/ui/src/components/__tests__/accessibility-wcag.spec.tsx` and `apps/web/src/shared/__tests__/application-accessibility.spec.tsx`, plus contrast matrix tests (`contrast-matrix.spec.ts`), runnable via `pnpm test:a11y`.
- **Frontend Testing Strategy**:
  - Jest + `jsdom` + `@testing-library/react` (`16.3.2`) + `@testing-library/jest-dom` (`7.0.0`).
  - `renderWithProviders()` (`apps/web/src/test/test-utils.tsx:31-66`) wraps components with all app providers (`skipBootstrap = true`).
  - **MSW Limitation**: As documented in `apps/web/src/test/jest-msw-setup.ts:1-14`, MSW v2 is **not** used in Jest due to ESM/CJS incompatibility with `ts-jest`; Jest specs spy on `global.fetch`. MSW runs only in browser dev mode when `VITE_ENABLE_MSW === 'true'`.

---

## 7. End-to-End User Interaction Trace

**Scenario: Searching & Rendering the Client Directory**

1. **Component**: `ClientListPage` (`apps/web/src/modules/client/routes/client-list-page.tsx:19-157`) verifies `auth.hasPermission('client:read')`, reads URL state via `useClientFilters()` (`useTableUrlState`), and calls `useClientList(params, { enabled: canRead })`.
2. **Query Hook**: `useClientList()` (`apps/web/src/modules/client/hooks/use-client-queries.ts:14-22`) invokes `useQuery` with `clientQueryKeys.list(params)`, `placeholderData: keepPreviousData`, and `clientApi.searchClients(params)`.
3. **API Client**: `clientApi.searchClients()` (`apps/web/src/modules/client/api/client-api.ts:32-63`) calls `httpClient.get<PaginatedClientsDTO>('/api/v1/clients', { params })`, injecting `Authorization: Bearer <token>` and `X-Tenant-ID`, handling 401 refresh+retry via `AuthTransportManager`.
4. **Backend**: `ClientController.search()` (`modules/client/presentation/controllers/client.controller.ts:290-303`) authenticates/authorizes and runs `SearchClientsUseCase`, returning `PaginatedResultDto<ClientProfileDto>`.
5. **UI Update**: `ClientListPage` passes `data.items` and `data.total` to `ClientListTable` -> `DataTable` (`apps/web/src/shared/table/components/data-table.tsx:26`), rendering sortable columns and server-side pagination.
