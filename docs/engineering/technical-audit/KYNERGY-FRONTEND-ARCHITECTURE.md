# KYNERGY — Frontend Architecture Deep-Dive Audit

> **Scope & Methodology**: Read-only implementation audit of `apps/web`, `packages/ui`, and shared workspace packages consumed by the frontend. Every architectural claim, version, and status classification is verified against source files, `package.json`, `pnpm-lock.yaml`, and test suites. Confirmed implementations are explicitly separated from stubs, unused infrastructure, and recommendations.

---

## Executive Summary

The Kynergy frontend (`apps/web`) is a **React 18.3.1 + TypeScript 5.7.3 + Vite 5.4.21** single-page application structured as a **modular feature architecture** inside an Nx 20.8.4 / pnpm 11.17.0 monorepo. It consumes a dedicated internal design system (`@kinergy-platform/ui`) built on **Tailwind CSS 3.4.19**, **Radix UI**, **Class Variance Authority (CVA)**, and **Lucide React**.

### Key Architectural Highlights

- **Security-First Auth Transport**: Access tokens are stored strictly in memory (`AuthTokenStore`), paired with HttpOnly refresh cookies and a single-flight refresh lock (`AuthTransportManager`), cancelling and clearing TanStack Query caches on logout/401.
- **URL-Driven Server State**: Server state is managed via **TanStack Query 5.101.4** with hierarchical query keys (`createQueryKeyFactory`), while table pagination, sorting, and filtering are synchronized to URL search parameters via `useTableUrlState` and **TanStack Table 8.21.3**.
- **Strict TypeScript & Accessibility**: `tsconfig.base.json` enforces `strict: true` and `noUncheckedIndexedAccess: true` (only 1 `any` cast and 0 `@ts-ignore` directives in non-test `apps/web/src`), alongside automated **WCAG 2.2 AA** contrast and `jest-axe` audits (`pnpm test:a11y`).

### Critical Findings Summary

1. **[Critical] Split Auth Refresh Lock**: `setupAuthTransport(httpClient)` (`apps/web/src/main.tsx:13`) instantiates a new `AuthTransportManager`, while `performSilentRefresh()` (`apps/web/src/modules/auth/api/auth-api.ts:15-21`) calls `acquireRefreshedToken()` on the module-level `authTransport` singleton—breaking single-flight locking across bootstrap vs. 401-interceptor refreshes.
2. **[High] Progress Upload Interceptor Bypass**: `HttpClient.upload()` (`apps/web/src/shared/api/http-client.ts:207-270`) switches to `XMLHttpRequest` when `onProgress` is provided, bypassing `requestInterceptors`, `responseInterceptors` (no 401 refresh/retry), and `Retry-After` parsing.
3. **[Medium] Architectural Drift & Unused Shared Infra**: `useStandardMutation` and `optimistic-mutation.ts` have **0** module usages; `scheduling` has 9 modals bypassing React Hook Form + Zod; no `@nx/enforce-module-boundaries` ESLint rule prevents `@kinergy-platform/core` imports in `kinesiology` and `sales`.

---

## Technology Inventory (Exact Versions)

| Category         | Package                                            | Declared (`package.json`)         | Resolved (`pnpm-lock.yaml`)     | Usage Evidence                                             |
| :--------------- | :------------------------------------------------- | :-------------------------------- | :------------------------------ | :--------------------------------------------------------- |
| **UI Core**      | `react`                                            | `^18.3.1`                         | `18.3.1`                        | `apps/web/src/main.tsx`, 497 files                         |
| **DOM**          | `react-dom`                                        | `^18.3.1`                         | `18.3.1`                        | `main.tsx`, portals in `sidebar.tsx`, `SlotInject.tsx`     |
| **Routing**      | `react-router-dom`                                 | `^6.28.0`                         | `6.30.4`                        | `router-provider.tsx`, `app-router.tsx`, 274 files         |
| **Server State** | `@tanstack/react-query`                            | `^5.62.0`                         | `5.101.4`                       | `query-provider.tsx`, `query-client.factory.ts`, 250 files |
| **DevTools**     | `@tanstack/react-query-devtools`                   | `^5.101.4`                        | `5.101.4`                       | `query-provider.tsx` (dev non-test only)                   |
| **Tables**       | `@tanstack/react-table`                            | `^8.21.3`                         | `8.21.3`                        | `data-table.tsx`, 22 files                                 |
| **Forms**        | `react-hook-form`                                  | `^7.54.0`                         | `7.82.0`                        | `shared/forms/components/form.tsx`, 45 files               |
| **Resolvers**    | `@hookform/resolvers`                              | `^3.9.1`                          | `3.10.0`                        | `@hookform/resolvers/zod`, 38 files                        |
| **Validation**   | `zod`                                              | `^3.24.1`                         | `3.25.76`                       | `env.schema.ts`, form & API contract schemas               |
| **Primitives**   | `@radix-ui/react-dialog`                           | `^1.1.23`                         | `1.1.23`                        | `packages/ui/src/components/overlay/dialog.tsx`            |
| **Polymorphism** | `@radix-ui/react-slot`                             | `^1.3.3`                          | `1.3.3`                         | `packages/ui/src/primitives/slot.tsx`                      |
| **Styling**      | `tailwindcss`                                      | `^3.4.17`                         | `3.4.19`                        | `apps/web/tailwind.config.js`, `globals.css`               |
| **Variants**     | `class-variance-authority`                         | `^0.7.1`                          | `0.7.1`                         | `packages/ui/src/primitives/variants.ts`                   |
| **Class Merge**  | `clsx` / `tailwind-merge`                          | `^2.1.1` / `^2.6.0`               | `2.1.1` / `2.6.1`               | `packages/ui/src/primitives/cn.ts`                         |
| **Icons**        | `lucide-react`                                     | `^0.468.0`                        | `0.468.0`                       | `navigation.config.ts`, `sidebar.tsx`, 210 files           |
| **Bundler**      | `vite` / `@vitejs/plugin-react`                    | `^5.4.11` / `^4.3.4`              | `5.4.21` / `4.7.0`              | `apps/web/vite.config.ts`                                  |
| **Testing**      | `jest` / `ts-jest` / `jsdom`                       | `^29.7.0` / `^29.2.5` / `^30.0.1` | `29.7.0` / `29.4.12` / `30.0.1` | `apps/web/jest.config.ts`, `packages/ui/jest.config.ts`    |
| **RTL & A11y**   | `@testing-library/react` / `jest-dom` / `jest-axe` | `^16.3.2` / `^7.0.0` / `^11.0.0`  | `16.3.2` / `7.0.0` / `11.0.0`   | `packages/ui/src/test-setup.ts`, 248+ spec files           |
| **API Mocking**  | `msw`                                              | `^2.15.0`                         | `2.15.0`                        | `apps/web/src/test/mocks/browser.ts` (dev browser only)    |

---

## 1. Application Architecture

### 1.1 Entry Points & Bootstrap Process

- **HTML Entry**: `apps/web/index.html` mounts `<div id="root">` (L18), loads Google Fonts `Inter` (L11), and executes `/src/main.tsx` (L19).
- **Bootstrap (`apps/web/src/main.tsx:8-38`)**:
  1. **Config Validation**: `getAppConfig()` (`apps/web/src/app/config/app-config.ts:40`) parses `__CLIENT_ENV__` (injected by Vite `define`) through Zod (`env.schema.ts`).
  2. **Auth Transport Wiring**: `setupAuthTransport(httpClient)` (`main.tsx:13`) attaches request/response interceptors and `authTokenStore` getters onto `httpClient`.
  3. **Dev Tooling**: Conditionally initializes MSW (`initMsw()`) and debug helpers only when `import.meta.env.DEV` is true (L17–23).
  4. **React Mount**: `createRoot(rootElement).render(<React.StrictMode><AppProvider><AppRouter /></AppProvider></React.StrictMode>)` (L30–36).

### 1.2 Provider Stack & Component Hierarchy

`AppProvider` (`apps/web/src/app/providers/app-provider.tsx:40-72`) composes **11 nested providers** outermost-to-innermost (with a `composeProviders` utility also available in `compose-providers.tsx:14`):

```mermaid
flowchart TD
  Root["main.tsx: bootstrap()"] --> AppProvider
  subgraph AppProvider["11-Layer Provider Stack (app-provider.tsx)"]
    direction TB
    P1["RootErrorBoundaryProvider"] --> P2["QueryProvider (TanStack Query)"]
    P2 --> P3["ThemeProvider (light/dark/system)"]
    P3 --> P4["SlotProvider (UI slot injection)"]
    P4 --> P5["NotificationProvider (Toasts)"]
    P5 --> P6["AuthProvider (useAuthState)"]
    P6 --> P7["LocaleProvider (en/es)"]
    P7 --> P8["FeatureFlagProvider"]
    P8 --> P9["RouterProvider (BrowserRouter)"]
    P9 --> P10["NavigationProvider (Sidebar/Nav)"]
    P10 --> P11["BreadcrumbProvider"]
  end
  AppProvider --> AppRouter["AppRouter (app-router.tsx)"]
  AppRouter --> Public["PublicRoute -> AuthLayout -> /auth/*"]
  AppRouter --> Protected["ProtectedRoute -> DashboardLayout -> ModuleRegistry"]
  Protected --> Guards["RequirePermission -> ErrorBoundary -> LazyView"]
  Guards --> Modules["Feature Modules (11 folders in src/modules/)"]
  Modules --> Shared["src/shared/ (HttpClient, DataTable, Forms, Auth)"]
  Modules --> UI["@kinergy-platform/ui (Radix + Tailwind + Tokens)"]
```

### 1.3 Directory Organization & Dependency Injection

- **`apps/web/src/app/`**: Composition root (`config/`, `layouts/`, `navigation/`, `providers/`, `routes/`, `breadcrumbs/`).
- **`apps/web/src/shared/`**: Cross-cutting infrastructure (`api/`, `auth/`, `components/`, `crud/`, `forms/`, `i18n/`, `lib/`, `query/`, `styles/`, `table/`, `ui/`).
- **`apps/web/src/modules/`**: Vertical feature slices (`auth`, `client`, `dashboard`, `gym`, `identity`, `intelligence`, `kinesiology`, `resources`, `sales`, `scheduling`, `settings`).
- **Dependency Injection Pattern**: Kynergy does **not** use an IoC container on the frontend. Instead, it uses:
  - **React Context** for cross-cutting services (`AuthProvider`, `QueryProvider`, `NotificationProvider`, `ThemeProvider`, `LocaleProvider`).
  - **Module Singletons** (`httpClient`, `authTokenStore`, `notificationService`, `moduleRegistry`).
  - **Optional Props Injection** for testability (`AuthProvider` accepts `skipBootstrap`, `QueryProvider` accepts `client`, `renderWithProviders` injects test-scoped instances).

### 1.4 Shared Packages & Import Boundaries

- **Consumed**: `@kinergy-platform/ui` (heavily used across `app/`, `shared/`, `modules/`).
- **Boundary Leak**: `@kinergy-platform/core` is imported directly in `apps/web/src/modules/kinesiology/types/treatment-history.types.ts:5`, `treatment-session.types.ts:1` (`SessionStatus`, `TreatmentSessionDTO`), `apps/web/src/modules/sales/components/pos/pos-item-browser.tsx:14`, and 5 `kinesiology/__tests__/*.spec.tsx` files.
- **Aliased but Unused in `apps/web/src`**: `@kinergy-platform/types`, `@kinergy-platform/utils`, `@kinergy-platform/config`, `@kinergy-platform/validation`, `@kinergy-platform/testing` (aliased in `vite.config.ts:44-53` and `tsconfig.app.json`). Conversely, `tsconfig.app.json:22` aliases `@kinergy-platform/client-domain`, which is missing from `vite.config.ts`.
- **Constraint Gap**: `eslint.config.js` has **no** `@nx/enforce-module-boundaries` rule, and `apps/web/project.json` / `packages/ui/project.json` have no Nx `tags`.

---

## 2. React and TypeScript

- **React 18**: Functional components throughout (`createRoot` in `main.tsx:30`, `StrictMode`, `React.lazy` + `Suspense`, `useTransition`/concurrent-safe TanStack Query). Only error boundaries (`RootErrorBoundaryProvider`, `ErrorBoundary`) use class components (`componentDidCatch` / `getDerivedStateFromError`).
- **Composition**: Uses `children`, render-props (`ErrorBoundary` `fallback`), `SlotTarget` / `SlotInject` (`shared/ui/slots/`), and Radix `Slot` (`asChild`) in `@kinergy-platform/ui` (`Button`).
- **TypeScript Strictness (`tsconfig.base.json:33-47`)**: `strict: true`, `noImplicitAny: true`, `strictNullChecks: true`, `noUnusedLocals: true`, `noUnusedParameters: true`, `noUncheckedIndexedAccess: true`.
- **Type Safety Audit**: `eslint.config.js:37` enforces `@typescript-eslint/no-explicit-any: 'error'` (relaxed only in `*.spec.*`/`*.test.*`). Non-test `apps/web/src` contains **only 1** `any` cast (`apps/web/src/app/routes/lazy-loading.tsx:43,75`) and **0** `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck` suppressions.
- **Custom Hooks**: Domain-encapsulated hooks (`useAuthState`, `useTableUrlState`, `useGenerationLifecycle`, `useClientList`, `useTreatmentSession`, `useDirtyGuard`).

---

## 3. Routing (`react-router-dom` `6.30.4`)

- **Router Configuration**: `RouterProvider` (`apps/web/src/app/providers/router-provider.tsx:8-10`) wraps `<BrowserRouter>`.
- **Module Registry (`apps/web/src/app/routes/module-registry.ts:25-73`)**: Feature modules register `ModuleRouteDefinition` objects (`id`, `prefix`, `isProtected`, `requiredPermissions`, `component`) onto `moduleRegistry`.
- **Route Hierarchy (`apps/web/src/app/routes/app-router.tsx:406-488`)**:
  - **Public Layout Route**: `<Route element={<PublicRoute />}>` -> `<Route element={<AuthLayout />}>` -> `/auth/*` (`login`, `reset-password`, `unauthorized`, `unauthenticated`).
  - **Protected Layout Route**: `<Route element={<ProtectedRoute />}>` -> `<Route element={<DashboardLayout />}>`:
    - `/` redirects to `/dashboard`; `/attendance` redirects to `/gym/attendance`.
    - Dynamically mounts `moduleRegistry.getProtectedModules()` wrapped in `<RequirePermission>`, `<ErrorBoundary>`, and `<LazyView>`.
  - **Fallback**: `<Route path="*" element={<NotFoundView />} />`.
- **Access Control**:
  - `ProtectedRoute` (`apps/web/src/modules/auth/components/protected-route.tsx:25-69`): Renders `SuspenseFallback` on `BOOTSTRAPPING`, recovery UI on `AUTHENTICATION_ERROR`, `<Navigate to="/auth/login?redirect=..." />` on `UNAUTHENTICATED`, or `<Outlet />` on `AUTHENTICATED`.
  - `PublicRoute` (`public-route.tsx:20-40`): Redirects authenticated users using `sanitizeRedirectPath()`.
  - `RequirePermission` & `HasPermission` (`permission-guard.tsx:21-119`): Evaluates `permission`/`permissions` and `role`/`roles` via `matchPermission()` / `matchRole()` (`permission-matcher.ts:26-247`, supporting `:`, `.`, `*`, and capability hierarchies). Renders `<ForbiddenView />` (403) on denial.
- **Navigation & URL Params**: `NavigationBuilder.build()` (`navigation.builder.ts:21-70`) filters `NavigationItem`s by permissions, roles, and tenant features. Search params are managed via `useSearchParams` in `useTableUrlState` and `useCalendarUrlState`.

---

## 4. State Management

Kynergy separates state into four distinct tiers:

| Tier                    | Mechanism                 | Where Used                                                                                                   | Lifecycle / Persistence                                  |
| :---------------------- | :------------------------ | :----------------------------------------------------------------------------------------------------------- | :------------------------------------------------------- |
| **Server State**        | TanStack Query `5.101.4`  | `modules/*/hooks/*queries.ts`, `*mutations.ts`                                                               | Cached in `QueryClient` (`staleTime: 5m`, `gcTime: 10m`) |
| **Client Global State** | React Context             | `AuthProvider`, `ThemeProvider`, `LocaleProvider`, `NotificationProvider`, `SlotProvider`                    | In-memory (+ `localStorage` for `kinergy_theme`)         |
| **Client Local State**  | `useState` / `useReducer` | Component UI state; `useGenerationLifecycle` (`useReducer` at L80 — **only** `useReducer` in `apps/web/src`) | Component mount                                          |
| **URL State**           | `useSearchParams`         | `useTableUrlState` (`shared/table/hooks/use-table-url-state.ts`), `useCalendarUrlState`                      | Browser URL query string                                 |
| **Form State**          | React Hook Form `7.82.0`  | `shared/forms/`, module forms (except 9 `scheduling` modals)                                                 | Form lifecycle                                           |

### TanStack Query Deep-Dive

- **Configuration (`apps/web/src/shared/query/query-client.factory.ts:10-51`)**:
  - `staleTime`: from `getAppConfig()` (5 min); `gcTime`: 10 min; `refetchOnWindowFocus: false`; `refetchOnReconnect: true`; `refetchOnMount: true`.
  - `retry`: Skips 4xx errors (`statusCode >= 400 && statusCode < 500`), retries 5xx/network up to `maxRetries` (3) with exponential backoff `Math.min(1000 * 2 ** attemptIndex, 30000)`. `mutations: { retry: false }`.
- **Query Keys (`apps/web/src/shared/query/query-key-factory.ts:25-39`)**: Hierarchical factory (`all`, `lists`, `list(filters)`, `details`, `detail(id)`), e.g., `clientQueryKeys` (`client-query-keys.ts:10-26`).
- **Mutations & Optimistic Updates**:
  - `useStandardMutation` (`shared/api/mutation-pipeline.ts:97-265`) and `optimistic-mutation.ts` (`executeOptimisticUpdate`, `rollbackOptimisticUpdate`) exist in `shared/`, but have **0 usages** in `apps/web/src/modules/**`—modules invoke TanStack `useMutation` directly with manual `queryClient.invalidateQueries()`.

---

## 5. API Communication

### 5.1 `HttpClient` (`apps/web/src/shared/api/http-client.ts:58-427`)

- **Transport**: Wraps native `fetch()` for `get`, `post`, `put`, `patch`, `delete`, `getBlob`, and uses `XMLHttpRequest` in `upload()` when `onProgress` is provided.
- **Timeouts & Cancellation**: **No built-in `timeoutMs`**. Supports caller `AbortSignal` (`RequestOptions.signal`), mapping `AbortError` to `RequestCanceledError` (`api-error.ts:107-112`).
- **Serialization & Headers**: `JSON.stringify` for object bodies; sets `Content-Type: application/json`, `Accept: application/json`, `X-Tenant-ID`, and `Authorization: Bearer <token>` (unless `skipAuth`). `buildUrl()` deduplicates `/api/v1` prefixes and skips `null`/`undefined` query params. Returns `null` on `204 No Content`.
- **Error Normalization (`api-error.ts:117-210`)**: Maps HTTP status codes + `Retry-After` to typed `ApiError` subclasses (`ValidationError`, `AuthenticationError`, `AuthorizationError`, `NotFoundError`, `ConflictError`, `RateLimitError`, `ServerError`, `NetworkError`, `RequestCanceledError`).
- **Known Defect (`upload()`)**: XHR branch (`http-client.ts:207-270`) bypasses `requestInterceptors` and `responseInterceptors` (no 401 silent refresh/retry) and omits `Retry-After` parsing.

### 5.2 Token Refresh & Complete HTTP Lifecycle

1. **Component** (`ClientListPage`) calls `useClientList(params)` -> `useQuery` -> `clientApi.searchClients(params)`.
2. **`HttpClient.request()`** builds `${apiBaseUrl}/clients?...`, injects `Bearer` token from `authTokenStore` and `X-Tenant-ID`, runs `requestInterceptors`, and calls `fetch()`.
3. **NestJS API** (`ClientController.search()`) authenticates/authorizes and returns `PaginatedResultDto<ClientProfileDto>`.
4. **401 Handling**: `AuthTransportManager.createResponseInterceptor()` (`auth-transport.ts:102-154`) catches 401 (skipping `/auth/refresh` and `X-Retry-Attempt`), awaits `acquireRefreshedToken()` (`POST /api/v1/auth/refresh` with `credentials: 'same-origin'` under single-flight `refreshPromise` lock), and retries once with `X-Retry-Attempt: 1`. _(Note: `setupAuthTransport` creates a separate manager instance from the `authTransport` singleton used by `performSilentRefresh()`.)_
5. **UI Update**: `useQuery` resolves `data` and `DataTable` renders rows.

---

## 6. Forms and Validation

- **Stack**: React Hook Form `7.82.0` + Zod `3.25.76` + `@hookform/resolvers/zod` `3.10.0`.
- **Shared Form Primitives (`apps/web/src/shared/forms/`)**:
  - `form.tsx:20-252`: `Form`, `FormField`, `FormItem`, `FormLabel`, `FormControl` (Radix `Slot` injecting `aria-describedby`, `aria-invalid`), `FormDescription`, `FormMessage` (`role="alert"`).
  - `FormValidationSummary` (`form-validation-summary.tsx:106-209`): `role="alert" aria-live="assertive"`, focuses first invalid field on failed submit.
  - `useApplyServerErrors` (`use-apply-server-errors.ts:63-102`): maps `ValidationError.details` to RHF `setError`.
  - `useDirtyGuard` (`use-dirty-guard.ts:80-129`) & `useDirtyDialogGuard` (`use-dirty-dialog-guard.ts:83`) + `ConfirmDiscardDialog`.
- **Representative Forms**:
  - `ClientRegistrationForm` (`client-registration-form.tsx:44-356`): `zodResolver(clientRegistrationSchema)`, `mode: 'onTouched'`, `isLockedRef` double-submit mutex, soft-duplicate warning (`PotentialMatchesCard`), hard-duplicate `setError`.
  - `useLoginForm` (`use-login-form.ts:74-159`): `zodResolver(loginSchema)`, `isSubmittingRef`, anti-enumeration `mapAuthErrorMessage()`.
  - `SaleCreatePage` (`sale-create-page.tsx:65-1230`): Dual-mode POS/manual form with `useFieldArray`, `useWatch`, `useDirtyGuard`, `useApplyServerErrors`, and `idempotencyKey`.
- **Architectural Drift**: 9 modals in `modules/scheduling` (e.g., `create-room-modal.tsx`, `edit-single-occurrence-modal.tsx`, `cancel-series-modal.tsx`) bypass RHF and `@shared/forms`, using raw `useState` + manual validation.

---

## 7. UI Architecture and Design System (`packages/ui`)

- **Structure (`packages/ui/src/index.ts`)**: Exports `components`, `contracts` (`SemanticStateProps`, `AccessibleControlProps`), `primitives` (`cn`, `Slot`, `cva`, `FOCUS_RING_CLASSES`, `DISABLED_CLASSES`), and `tokens`.
- **Tokens & Theming**:
  - `tokens.config.ts`: `OFFICIAL_BRAND_TOKENS` (`kinergyGreen #68CE39`, `kinergyForest #3F5F25`, `kinergyCharcoal #202522`), `SEMANTIC_STATUS_TOKENS`, `LIGHT_SEMANTIC_COLORS`, `DARK_SEMANTIC_COLORS`.
  - `apps/web/tailwind.config.js`: `darkMode: ['class']`, maps semantic CSS variables (`hsl(var(--...))`).
  - `apps/web/src/shared/styles/globals.css`: `:root` and `.dark` HSL variables + `@media (prefers-reduced-motion: reduce)`.
- **Component Usage Audit**:
  - **Used in `apps/web`**: `Alert`, `Avatar`, `Badge`, `Button` (`isLoading`, `asChild`), `Card`, `Skeleton`, `Spinner`, `StateView`, `Toast`, `FormField`, `PasswordInput`, `Input`, `Dialog` (`@radix-ui/react-dialog`), `Select`, `Textarea`.
  - **Unused in `apps/web` (only tested in `packages/ui`)**: `StatusBadge`/`StatusIndicator`, `Checkbox`, `RadioGroup`/`Radio`, `Separator`, `Switch`, `Tabs`.
- **Key Composite Patterns**:
  - **Tables**: `DataTable` (`shared/table/components/data-table.tsx:26-227`) with manual sorting/pagination, `aria-sort`, horizontal scroll, and 4 states.
  - **Navigation & Layouts**: `Sidebar` (`shared/components/sidebar/sidebar.tsx`, `Ctrl/Cmd+B` collapse, mobile drawer `< md` 768px), `Header`, `DashboardLayout`, `MainLayout`, `AuthLayout`.

---

## 8. Frontend Feature Modules Matrix

| Module                   | Path (`apps/web/src/modules/`)                                     | Main Routes                                                                        | Key APIs / Forms                                                                                              | Status                                                                           |
| :----------------------- | :----------------------------------------------------------------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------- |
| **Authentication**       | `auth/`, `identity/authentication/`                                | `/auth/login`, `/auth/unauthorized`, `/auth/reset-password`                        | `POST /auth/login`, `/refresh`, `/logout`, `GET /auth/me`; `loginSchema`                                      | **IMPLEMENTED** (`/auth/reset-password` is **STUBBED**)                          |
| **Dashboard**            | `dashboard/`                                                       | `/dashboard`                                                                       | Cross-module (`attendance`, `inventory`, `scheduling`, `sales`); `dashboard-api.ts` (simulated dev endpoints) | **IMPLEMENTED**                                                                  |
| **Clients**              | `client/`                                                          | `/clients`, `/clients/new`, `/clients/:id`, `/timeline`, `/treatments`             | `/api/v1/clients/*`; `clientRegistrationSchema`, `clientUpdateSchema`                                         | **IMPLEMENTED**                                                                  |
| **Scheduling**           | `scheduling/`                                                      | `/scheduling`, `/scheduling/book`, `/scheduling/rooms`, `/rooms`                   | `/api/v1/scheduling/*`; `appointmentBookingFormSchema` (9 modals use raw `useState`)                          | **IMPLEMENTED**                                                                  |
| **Kinesiology**          | `kinesiology/`                                                     | `/kinesiology/sessions/:id`, `/kinesiology/clients/:id/history`                    | `/api/v1/kinesiology/*`; `soapNotesSchema`, checkout                                                          | **IMPLEMENTED**                                                                  |
| **Gym**                  | `gym/` (`attendance`, `memberships`, `plans`, `trainer-dashboard`) | `/gym/memberships/*`, `/gym/plans/*`, `/gym/attendance`, `/gym/trainer-dashboard`  | `/api/v1/gym/*`; `checkInSchema`, `createMembershipSchema`, `createPlanSchema`                                | **IMPLEMENTED**                                                                  |
| **Resources**            | `resources/overview/`, `resources/assets/`                         | `/resources`, `/resources/overview`, `/resources/valuation`, `/resources/assets/*` | `/api/v1/resources/overview`, `/assets/*`; `createAssetSchema`                                                | **IMPLEMENTED**                                                                  |
| **Sales**                | `sales/`                                                           | `/sales`, `/sales/new`, `/sales/payments/*`, `/sales/:id/receipt`                  | `/api/v1/sales/*`, `/payments/*`, `/receipts/*`; `createSaleSchema`, POS                                      | **IMPLEMENTED**                                                                  |
| **Inventory**            | `resources/inventory/` _(sub-module)_                              | `/resources/inventory/*`, `/low-stock`, `/:id/movements`                           | `/api/v1/resources/inventory/*`; `createProductSchema`, stock ops                                             | **IMPLEMENTED**                                                                  |
| **Products**             | _(none — lives in `resources/inventory/`)_                         | `/resources/inventory/*`                                                           | `ProductCreateForm`, `ProductEditForm`, `ArchiveProductDialog`                                                | **MISSING** standalone (in `resources/inventory`)                                |
| **Settings**             | `settings/`                                                        | `/settings/general`, `/settings/security`                                          | `GET /auth/me`, `POST /auth/change-password`, `/logout`                                                       | **PARTIAL** (profile update unsupported; `GeneralSettingsForm` unused/simulated) |
| **Kynergy Intelligence** | `intelligence/` (`assistant/`, `knowledge/`)                       | `/intelligence/chat/:id?`, `/intelligence/knowledge/*`                             | `/api/v1/ai/health`, `/conversations/*`, `/knowledge/documents/*`, `/query`                                   | **IMPLEMENTED**                                                                  |

---

## 9. Error Handling and User Experience

- **Error Boundaries**: `RootErrorBoundaryProvider` (app-wide, stack trace only in dev) and `ErrorBoundary` (per-module route in `AppRouter`).
- **4-State UI Contract**: `StateView` (`packages/ui`) and `CrudStateView` (`shared/crud/`) enforce Loading (`Skeleton`), Error (retry), Empty/Unauthorized, and Populated states.
- **Notifications**: `NotificationProvider` / `notificationService` (`app/providers/notification-provider.tsx`) provides 2500ms fingerprint deduplication and safe `ApiError` formatting.
- **Confirmation Dialogs**: `ConfirmDiscardDialog` (`shared/forms/`) + 12+ domain action dialogs (`ClientArchiveDialog`, `CancelSaleDialog`, `RetireAssetDialog`, `DeleteConversationDialog`, etc.).
- **Accessibility & Responsive Design**: `jest-axe` WCAG 2.2 AA suites, `contrast.ts` luminance matrix, `aria-sort` in `DataTable`, `aria-live="assertive"` in `FormValidationSummary`, `md:` (768px) mobile drawer / desktop sidebar split, `prefers-reduced-motion`.

---

## 10. Testing Strategy

- **Setup**: Jest `29.7.0` + `ts-jest` + `jsdom` (`apps/web/jest.config.ts`, `packages/ui/jest.config.ts`). `packages/ui` configures `setupFilesAfterEnv` (`jest-dom` + `jest-axe`), whereas `apps/web/jest.config.ts` does **not** (specs import them per-file).
- **Test Helpers**: `renderWithProviders()` (`apps/web/src/test/test-utils.tsx:31-66`) wraps components in all providers with `skipBootstrap = true`.
- **MSW Strategy**: `apps/web/src/test/jest-msw-setup.ts:1-14` disables MSW v2 in Jest due to ESM/CJS incompatibility with `ts-jest`; Jest tests spy on `global.fetch`. Browser MSW (`browser.ts`) runs only when `DEV && VITE_ENABLE_MSW === 'true'`.
- **Coverage & Volume**: `277` spec files in `apps/web/src` + `10` in `packages/ui/src`. **No `coverageThreshold`** is enforced in Jest configs.
- **Gaps**: No Playwright/Cypress browser E2E suite; `dashboard` (1 spec), `settings` (3 specs), and `auth` (6 specs) have light test counts compared to `intelligence` (76) and `resources` (44).

---

## 11. Frontend Performance

- **Code Splitting**: Route-level `React.lazy` wrapped in `lazyWithRetry()` (`lazy-loading.tsx:43-58`, 500ms single retry).
- **Bundling (`apps/web/vite.config.ts`)**: `reportCompressedSize: true`, output to `dist/apps/web`. **No `manualChunks`** configured (relies on Vite defaults + route splits).
- **Memoization**: `296` `useMemo`/`useCallback`/`React.memo` occurrences in non-test `apps/web/src` (`React.memo` concentrated in `intelligence/assistant/components/`).
- **Query Caching**: 5-minute `staleTime`, 10-minute `gcTime`, `refetchOnWindowFocus: false`, `keepPreviousData` on paginated tables.

---

## 12. Technical Findings (Severity Classified)

| Severity     | Finding                                                                                                                  | Location                                                                 |
| :----------- | :----------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| **Critical** | Split `AuthTransportManager` instances break single-flight refresh locking between bootstrap and 401 interceptor         | `main.tsx:13`, `auth-transport.ts:163-174`, `auth-api.ts:15-21`          |
| **High**     | `HttpClient.upload()` XHR branch bypasses request/response interceptors (no 401 refresh/retry) and `Retry-After` parsing | `apps/web/src/shared/api/http-client.ts:207-270`                         |
| **High**     | Missing `@nx/enforce-module-boundaries` allows `@kinergy-platform/core` imports in `kinesiology` and `sales`             | `eslint.config.js`, `kinesiology/types/*`, `pos-item-browser.tsx:14`     |
| **Medium**   | Dead shared infra: `useStandardMutation` and `optimistic-mutation.ts` have 0 module usages                               | `shared/api/mutation-pipeline.ts`, `shared/query/optimistic-mutation.ts` |
| **Medium**   | Form architecture drift: 9 `scheduling` modals use raw `useState` instead of RHF + Zod + `@shared/forms`                 | `apps/web/src/modules/scheduling/components/**`                          |
| **Medium**   | Settings module is partial: self-service profile update unsupported; `GeneralSettingsForm` is unused/simulated           | `apps/web/src/modules/settings/**`                                       |
| **Medium**   | `HttpClient` has no built-in request timeout (`AbortSignal.timeout`) and duplicates `fetch` logic in `getBlob()`         | `apps/web/src/shared/api/http-client.ts:124-185`                         |
| **Low**      | 6 `packages/ui` components (`StatusBadge`, `Checkbox`, `RadioGroup`, `Separator`, `Switch`, `Tabs`) unused in `apps/web` | `packages/ui/src/components/`                                            |
| **Low**      | `tsconfig.app.json` aliases `@kinergy-platform/client-domain` which is missing from `vite.config.ts`                     | `apps/web/tsconfig.app.json:22`, `apps/web/vite.config.ts`               |
| **Low**      | `apps/web/jest.config.ts` lacks `setupFilesAfterEnv` and `coverageThreshold`; no browser E2E runner (Playwright)         | `apps/web/jest.config.ts`                                                |

---

## 13. Senior Engineering Interview Preparation

### 1. Auth Transport & Token Security (`AuthTokenStore`, `AuthTransportManager`)

- **What & Why**: In-memory access token + HttpOnly refresh cookie + single-flight `refreshPromise` lock prevents XSS token theft (`localStorage`) and concurrent 401 refresh storms.
- **How & Where**: `auth-token-store.ts` + `auth-transport.ts` + `use-auth-state.ts` (clears `QueryClient` on logout/401).
- **Alternatives & Trade-offs**: BFF cookie proxy (simpler client, stateful server) vs. `localStorage` JWT (survives reload, XSS-vulnerable).
- **Senior Concepts**: XSS vs CSRF, single-flight deduplication, `X-Retry-Attempt` loop guard, `BOOTSTRAPPING` state machine.
- **5 Interview Questions**:
  1. Why store the JWT access token in memory instead of `localStorage`, and how do you handle hard page reloads?
  2. How do you prevent 5 parallel 401 API responses from triggering 5 concurrent `/auth/refresh` calls under Refresh Token Rotation?
  3. What happens if `setupAuthTransport` and `performSilentRefresh` use different `AuthTransportManager` instances?
  4. Why must `queryClient.cancelQueries()` and `queryClient.clear()` run on logout/401?
  5. Why does `HttpClient.upload()` using `XMLHttpRequest` risk failing silently on expired tokens?

### 2. Server State & URL Synchronization (TanStack Query + `useTableUrlState`)

- **What & Why**: Separates server cache (`@tanstack/react-query`) from URL filter/pagination state (`useSearchParams`) so views are bookmarkable and deduplicated.
- **How & Where**: `query-client.factory.ts`, `query-key-factory.ts`, `use-table-url-state.ts`, `data-table.tsx`.
- **Alternatives & Trade-offs**: Redux Toolkit Query, SWR, local `useState` (loses back-button/shareability).
- **Senior Concepts**: `staleTime` vs `gcTime`, hierarchical query keys, `keepPreviousData`, 4xx vs 5xx retry policies.
- **5 Interview Questions**:
  1. Explain the difference between `staleTime` and `gcTime` in TanStack Query v5.
  2. How do hierarchical query keys (`all`, `lists`, `list(filters)`, `detail(id)`) simplify cache invalidation?
  3. Why should `retry` skip 4xx HTTP errors while retrying 5xx/network errors with exponential backoff?
  4. How does `useTableUrlState` prevent an API call on every keystroke while keeping the URL in sync?
  5. What are the trade-offs of `placeholderData: keepPreviousData` during table pagination?

### 3. Forms, Validation & Server Error Mapping (RHF + Zod + `@shared/forms`)

- **What & Why**: Uncontrolled/minimal-rerender form state (`react-hook-form`) with runtime/compile-time schema sharing (`zod`) and accessible error summaries.
- **How & Where**: `shared/forms/components/form.tsx`, `FormValidationSummary`, `useApplyServerErrors`, `useDirtyGuard`.
- **Alternatives & Trade-offs**: Formik, controlled `useState` forms (higher re-render cost, ad-hoc validation—seen in `scheduling` modals).
- **Senior Concepts**: `zodResolver`, `mode: 'onTouched'`, `aria-describedby` / `aria-invalid`, double-submit mutex (`isLockedRef`), `useBlocker` dirty guards.
- **5 Interview Questions**:
  1. Why does React Hook Form outperform naive controlled `useState` forms on large forms like `SaleCreatePage`?
  2. How do you map NestJS `ValidationError` field details back onto specific RHF inputs?
  3. How does `FormValidationSummary` improve accessibility (`aria-live="assertive"`, focus management) on submit?
  4. How do you prevent double-submissions when a user clicks Submit twice before React state updates?
  5. How does `useDirtyGuard` handle both React Router navigation (`useBlocker`) and browser tab closes (`beforeunload`)?

### 4. Component Architecture & Design System (`packages/ui`)

- **What & Why**: Token-driven, accessible component library wrapping Radix UI primitives with Tailwind + CVA (`Button`, `Dialog`, `StateView`).
- **How & Where**: `packages/ui/src/{primitives,contracts,tokens,components}`.
- **Alternatives & Trade-offs**: MUI/Chakra (heavier runtime CSS-in-JS), raw Tailwind (inconsistent variants/a11y).
- **Senior Concepts**: Polymorphic `asChild` (`@radix-ui/react-slot`), `clsx` + `tailwind-merge` precedence, HSL CSS variables for runtime dark mode, WCAG 2.2 AA contrast.
- **5 Interview Questions**:
  1. Why combine `clsx` with `tailwind-merge` in `cn()`, and what bug does `tailwind-merge` prevent?
  2. How does Radix `Slot` (`asChild`) work, and why is it preferable to an `as` prop in TypeScript?
  3. How does Kynergy's HSL CSS variable architecture enable dark mode without duplicating component styles?
  4. What accessibility attributes must a custom `Dialog` and `DataTable` provide for WCAG 2.2 AA compliance?
  5. Why is `StateView` (Loading/Error/Empty/Populated) modeled as a shared contract across modules?

### 5. Routing, Code Splitting & Module Boundaries

- **What & Why**: Declarative module registry (`moduleRegistry`) + `React.lazy` (`lazyWithRetry`) + permission guards (`RequirePermission`).
- **How & Where**: `app-router.tsx`, `module-registry.ts`, `lazy-loading.tsx`, `permission-guard.tsx`.
- **Alternatives & Trade-offs**: Centralized static route table, file-based routing (Next.js/TanStack Router).
- **Senior Concepts**: Chunk load failure recovery (`lazyWithRetry`), RBAC vs route authentication, Nx module boundary enforcement, bundle leakage (`@kinergy-platform/core`).
- **5 Interview Questions**:
  1. How does `lazyWithRetry` mitigate chunk-load failures after a new frontend deployment?
  2. What is the difference between `ProtectedRoute` (authentication) and `RequirePermission` (authorization) in UX?
  3. Why is importing `@kinergy-platform/core` directly in `apps/web` risky in a full-stack monorepo?
  4. How would you configure `@nx/enforce-module-boundaries` and Vite `manualChunks` to optimize bundle size?
  5. How do you sanitize `?redirect=` query parameters after login to prevent open-redirect vulnerabilities?
