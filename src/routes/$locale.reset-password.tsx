import { useEffect, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiLockPasswordLine } from "@remixicon/react";
import { createFileRoute } from "@tanstack/react-router";

import { AuthPageActions } from "@/components/auth/auth-page-actions";
import { ResetPasswordLinkForm } from "@/components/auth/reset-password-link-form";
import { APP_WEBSITE_URL } from "@/lib/constants";
import type { Locale } from "@/lib/i18n/config";
import { dashboardPageTitle } from "@/lib/page-title";
import Link from "@/lib/router";
export const Route = createFileRoute("/$locale/reset-password")({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.accountLinks.resetPassword.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages: t } = Route.useRouteContext();
  const [hash, setHash] = useState("");
  useEffect(() => {
    setHash(window.location.hash);
  }, []);
  const buildHref = (item: Locale) => `/${item}/reset-password${hash}`;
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
                <RiLockPasswordLine aria-hidden="true" className="size-5" />
                {t.accountLinks.resetPassword.title}
              </h1>
            </CardTitle>
            <AuthPageActions
              locale={locale}
              messages={t}
              buildHref={buildHref}
            />
          </div>
          <CardDescription>
            {t.accountLinks.resetPassword.subtitle}
          </CardDescription>
        </CardHeader>
        <CardContent className="pb-8">
          <ResetPasswordLinkForm
            locale={locale}
            copy={t.accountLinks.resetPassword}
          />
        </CardContent>
      </Card>
    </main>
  );
}
