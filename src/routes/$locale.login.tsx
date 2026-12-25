import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiLoginBoxLine } from "@remixicon/react";
import { createFileRoute } from "@tanstack/react-router";

import { AuthPageActions } from "@/components/auth/auth-page-actions";
import { LoginForm } from "@/components/auth/login-form";
import { APP_WEBSITE_URL } from "@/lib/constants";
import { safeLoginNext } from "@/lib/form-helpers";
import { dashboardPageTitle } from "@/lib/page-title";
import Link from "@/lib/router";

function withNext(pathname: string, nextPath: string) {
  const params = new URLSearchParams();
  if (nextPath) params.set("next", nextPath);
  return params.size ? `${pathname}?${params}` : pathname;
}
export const Route = createFileRoute("/$locale/login")({
  validateSearch: (search: Record<string, unknown>) => ({
    next: typeof search.next === "string" ? search.next : undefined,
  }),
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.login.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages: t } = Route.useRouteContext();
  const nextPath = safeLoginNext(Route.useSearch().next, `/${locale}/app`);
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="grid min-h-svh place-items-center p-4 outline-none"
    >
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-2">
          <div className="flex w-full items-center justify-center py-8 text-4xl text-primary">
            <Link href={APP_WEBSITE_URL} target="_blank">
              {t.appName}
            </Link>
          </div>
          <div className="flex items-center justify-between gap-2">
            <CardTitle
              asChild
              className="inline-flex items-center gap-2 text-xl"
            >
              <h1>
                <RiLoginBoxLine aria-hidden="true" className="size-5" />
                {t.login.title}
              </h1>
            </CardTitle>
            <AuthPageActions
              locale={locale}
              messages={t}
              buildHref={(item) => withNext(`/${item}/login`, nextPath)}
            />
          </div>
          <CardDescription>{t.login.subtitle}</CardDescription>
        </CardHeader>
        <CardContent className="pb-8">
          <LoginForm
            locale={locale}
            nextPath={nextPath}
            usernameLabel={t.login.username}
            passwordLabel={t.login.password}
            signInLabel={t.login.signIn}
            signingInLabel={t.loginForm.signingIn}
            verifyingSecurityLabel={t.loginForm.verifyingSecurity}
            securityVerificationFailedLabel={
              t.loginForm.securityVerificationFailed
            }
            securityVerificationTitleLabel={
              t.loginForm.securityVerificationTitle
            }
            retrySecurityLabel={t.loginForm.retrySecurityVerification}
            redirectingLabel={t.loginForm.redirecting}
            invalidCredentialsLabel={t.login.invalidCredentials}
            failedLabel={t.loginForm.failed}
          />
        </CardContent>
      </Card>
    </main>
  );
}
