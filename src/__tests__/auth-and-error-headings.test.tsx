import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const routerState = vi.hoisted(() => ({
  pathname: "/en/missing-page",
  search: {} as Record<string, unknown>,
  context: {
    locale: "en" as const,
    messages: {
      appName: "InsightFlare",
      login: {
        title: "Sign in",
        subtitle: "Sign in to your account",
        username: "Username",
        password: "Password",
        signIn: "Sign in",
        invalidCredentials: "Invalid credentials",
      },
      loginForm: {
        signingIn: "Signing in",
        verifyingSecurity: "Verifying security",
        securityVerificationFailed: "Verification failed",
        securityVerificationTitle: "Security check",
        retrySecurityVerification: "Retry",
        redirecting: "Redirecting",
        failed: "Login failed",
      },
      accountLinks: {
        invite: {
          title: "Accept invitation",
          subtitle: "Complete your account setup",
        },
        resetPassword: {
          title: "Reset password",
          subtitle: "Choose a new password",
        },
      },
      integrations: {
        consentTitle: "Authorize application",
        consentSubtitle: "Review requested permissions",
        grantPreviewDone: "Preview approved",
        grantDenied: "Access denied",
        grantPreviewSafe: "Demo mode only",
        retry: "Retry",
        grantInfo: "Application details",
        app: "Application",
        grantAccount: "Account",
        callback: "Callback",
        failed: "Failed",
        grantDeny: "Deny",
        grantAllow: "Allow",
        unavailable: "Unavailable",
      },
    },
  },
}));

const queryState = vi.hoisted(() => ({
  data: {
    name: "ChatGPT",
    host: "chatgpt.com",
    resource: "https://demo.insightflare.net/mcp",
    account: "Demo User",
    allowedScopes: ["analytics:read"],
    requestedScopes: ["analytics:read"],
    systemAdmin: false,
  } as Record<string, unknown> | undefined,
  isPending: false,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useRouteContext: () => routerState.context,
    useSearch: () => routerState.search,
  }),
  createRootRoute: (options: Record<string, unknown>) => ({
    options,
    useLoaderData: () => ({}),
  }),
  HeadContent: () => null,
  Outlet: () => null,
  ScriptOnce: () => null,
  Scripts: () => null,
  useLocation: (opts?: {
    select?: (location: { pathname: string; searchStr: string }) => unknown;
  }) => {
    const location = { pathname: routerState.pathname, searchStr: "" };
    return opts?.select ? opts.select(location) : location;
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: queryState.data,
    isPending: queryState.isPending,
  }),
}));

vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/lib/router", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/components/auth/auth-page-actions", () => ({
  AuthPageActions: () => <div data-testid="auth-actions" />,
}));

vi.mock("@/components/auth/login-form", () => ({
  LoginForm: () => <form data-testid="login-form" />,
}));

vi.mock("@/components/auth/invite-link-form", () => ({
  InviteLinkForm: () => <form data-testid="invite-form" />,
}));

vi.mock("@/components/auth/reset-password-link-form", () => ({
  ResetPasswordLinkForm: () => <form data-testid="reset-password-form" />,
}));

vi.mock("@/components/dashboard/integrations/grant-selection-editor", () => ({
  fetchChoices: vi.fn(),
  loadDemoChoices: vi.fn(),
  selectionValid: () => true,
  GrantSelectionEditor: () => <div data-testid="grant-selection-editor" />,
}));

vi.mock("@/lib/external-services.functions", () => ({
  loadExternalServices: vi.fn(),
}));

import errorPages from "@/lib/i18n/generated/error-pages";
import { ErrorPage, NotFoundPage } from "@/routes/__root";
import { Route as AuthorizeRoute } from "@/routes/$locale.authorize";
import { Route as InviteRoute } from "@/routes/$locale.invite";
import { Route as LoginRoute } from "@/routes/$locale.login";
import { Route as ResetPasswordRoute } from "@/routes/$locale.reset-password";

describe("auth and error page h1 headings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    routerState.pathname = "/en/missing-page";
    routerState.search = {};
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderAndAssertSingleH1(
    element: ReactNode,
    expectedText: string,
  ) {
    await act(async () => root.render(element));

    const headings = container.querySelectorAll("h1");
    expect(headings).toHaveLength(1);

    const h1 = headings[0];
    expect(h1.getAttribute("data-slot")).toBe("card-title");
    expect(h1.textContent?.trim()).toBe(expectedText);

    const icon = h1.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    return h1;
  }

  it("renders a single h1 CardTitle on the login route", async () => {
    const LoginPage = LoginRoute.options.component as ComponentType;
    await renderAndAssertSingleH1(<LoginPage />, "Sign in");
  });

  it("renders a single h1 CardTitle on the invite route", async () => {
    const InvitePage = InviteRoute.options.component as ComponentType;
    await renderAndAssertSingleH1(<InvitePage />, "Accept invitation");
  });

  it("renders a single h1 CardTitle on the reset-password route", async () => {
    const ResetPasswordPage = ResetPasswordRoute.options
      .component as ComponentType;
    await renderAndAssertSingleH1(<ResetPasswordPage />, "Reset password");
  });

  it("renders a single h1 CardTitle before h2 headings on the authorize route", async () => {
    routerState.search = {
      handle: "a".repeat(43),
    };
    const AuthorizePage = AuthorizeRoute.options.component as ComponentType;
    const h1 = await renderAndAssertSingleH1(
      <AuthorizePage />,
      "Authorize application",
    );

    const h2 = container.querySelector("h2");
    expect(h2).not.toBeNull();
    expect(
      h1.compareDocumentPosition(h2!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("renders a single h1 CardTitle on the 404 NotFoundPage", async () => {
    const h1 = await renderAndAssertSingleH1(
      <NotFoundPage />,
      errorPages.en.notFoundTitle,
    );
    expect(h1.className).toContain("text-lg");
  });

  it("renders a single h1 CardTitle on the 500 ErrorPage", async () => {
    const h1 = await renderAndAssertSingleH1(
      <ErrorPage error={new Error("Boom")} />,
      errorPages.en.errorTitle,
    );
    expect(h1.className).toContain("text-lg");
  });
});
