---
trigger: model_decision
description: 'Apply when working in apps/web/**/* or packages/ui/**/* or modifying React components, TanStack Query, React Hook Form + Zod, URL state, design system, or accessibility.'
---

# Frontend Conventions (`apps/web` & `packages/ui`)

## Architecture & Directory Structure

- **Stack:** React 18, Vite (`@nx/vite`), React Router v6 (`react-router-dom`), TanStack Query v5 (`@tanstack/react-query`), React Hook Form (`react-hook-form`) + `@hookform/resolvers/zod`, Tailwind CSS, Radix UI, `lucide-react`.
- **Directory Layout (`apps/web/src/`):**
  - `app/` — App shell, `providers/`, `router/`, `routes/`, `layouts/`, `navigation/`, `breadcrumbs/`, `config/`.
  - `modules/` — Feature modules aligned to bounded contexts (`auth`, `client`, `dashboard`, `gym`, `identity`, `intelligence`, `kinesiology`, `resources`, `sales`, `scheduling`, `settings`).
  - `shared/` — Cross-cutting UI (`api/`, `auth/`, `components/`, `crud/`, `forms/`, `hooks/`, `i18n/`, `lib/`, `logger/`, `query/`, `styles/`, `table/`, `types/`, `ui/`). Keep business logic out of `shared/` and `packages/ui`.
- **Path Aliases (`tsconfig.base.json`):** Use `@/*`, `@app/*`, `@modules/*`, `@shared/*`, and `@kinergy-platform/ui`. Expose module contracts via `index.ts`.

## Single-Responsibility State Taxonomy

Never duplicate state across boundaries:

- **Server State:** Owned exclusively by `@tanstack/react-query`. Never copy API responses into `useState` or global React Context. Use structured query key factories and invalidate queries on mutations.
- **URL State:** Owned by React Router (`useSearchParams`, `useNavigate`). Table filters, sorting, pagination, search terms, and active tabs MUST live in URL query parameters so views are bookmarkable.
- **Form State:** Owned by `react-hook-form` with `zod` schemas via `@hookform/resolvers/zod`.
- **Local UI State:** Transient modals, drawers, dropdowns, and hover states stay in component-local `useState`/`useReducer`.
- **Auth State:** Kept in memory / `httpOnly` cookies via Auth Context + HTTP interceptor. **NEVER** store JWTs in `localStorage` or `sessionStorage`.
- **Theme State:** Driven by CSS custom properties (HSL tokens) and `cn()` (`clsx` + `tailwind-merge`). Avoid hardcoded hex colors.

## UI Contracts & Accessibility

- **4-State UI Contract:** Every data-driven view MUST handle **Loading** (skeleton/spinner), **Error** (actionable retry/fallback), **Empty** (clear empty state), and **Populated** states.
- **Design System & Primitives:** Reuse `@kinergy-platform/ui` and `apps/web/src/shared/ui` components (Radix-backed, `React.forwardRef`, `asChild` composition where applicable).
- **WCAG 2.2 AA Accessibility:** Maintain semantic HTML, keyboard navigation, focus management, ARIA attributes, and color contrast. Verify with `pnpm test:a11y` (`jest-axe` accessibility and contrast suites).
