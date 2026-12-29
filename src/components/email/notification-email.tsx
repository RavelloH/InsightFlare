import * as React from "react";

import { EmailBadge } from "@/components/email/ui/email-badge";
import { EmailButton } from "@/components/email/ui/email-button";
import { EmailCard } from "@/components/email/ui/email-card";
import { EmailLayout } from "@/components/email/ui/email-layout";
import {
  EmailMetricCard,
  EmailMetricGrid,
} from "@/components/email/ui/email-metric";
import { EmailPicture } from "@/components/email/ui/email-picture";
import { EmailRanking } from "@/components/email/ui/email-ranking";
import { EmailTable } from "@/components/email/ui/email-table";
import {
  createEmailTextStyles,
  emailBreakTextStyle,
  emailDirectionColors,
  emailNoWrapStyle,
  emailTableResetStyle,
  emailTheme,
} from "@/components/email/ui/email-theme";
import type { Locale } from "@/lib/i18n/config";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type {
  NotificationDetail,
  NotificationInsightDetail,
  NotificationPicture,
} from "@/lib/notifications/detail";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import type { NotificationSeverity } from "@/lib/notifications/message-types";

export interface NotificationEmailProps {
  locale: Locale;
  detail: NotificationDetail;
  severity: NotificationSeverity;
  /** The addresses of the pictures that have one. */
  images: ReadonlyMap<NotificationPicture, string>;
  /** Complete addresses, known once this instance knows its own. */
  links?: { readonly open?: string; readonly rules?: string };
}

const smallText = {
  margin: "2px 0 0",
  color: emailTheme.colors.mutedForeground,
  fontSize: "12px",
  lineHeight: "18px",
  ...emailBreakTextStyle,
} satisfies React.CSSProperties;

function InsightRow({
  item,
  image,
}: {
  item: NotificationInsightDetail;
  image: string | undefined;
}) {
  const border = `1px solid ${emailTheme.colors.border}`;
  const hasPicture = item.picture && image;
  return (
    <>
      <tr>
        <td
          style={{
            padding: "12px 12px 12px 0",
            borderTop: border,
            verticalAlign: "top",
          }}
        >
          <p
            style={{
              margin: 0,
              color: emailTheme.colors.foreground,
              fontSize: "14px",
              fontWeight: "500",
              lineHeight: "20px",
              ...emailBreakTextStyle,
            }}
          >
            {item.title}
          </p>
          <p style={{ ...smallText, color: emailTheme.colors.foreground }}>
            {item.numbers}
          </p>
          <p style={smallText}>
            {[...item.labels, ...item.details].join(" · ")}
          </p>
        </td>
        <td
          style={{
            padding: "12px 0",
            borderTop: border,
            color: emailDirectionColors[item.direction],
            fontSize: "18px",
            fontWeight: "600",
            lineHeight: "24px",
            textAlign: "right",
            verticalAlign: "top",
            ...emailNoWrapStyle,
          }}
        >
          {item.change}
        </td>
      </tr>
      {hasPicture ? (
        <tr>
          <td colSpan={2} style={{ padding: "0 0 14px" }}>
            <EmailPicture picture={item.picture} src={image} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

export function NotificationEmail({
  locale,
  detail,
  severity,
  images,
  links = {},
}: NotificationEmailProps) {
  const { common, report } = NOTIFICATION_EMAIL_MESSAGES[locale];
  const textStyles = createEmailTextStyles();
  const { content, lead, figures, note, picture, conditions } = detail;
  const { overview, rankings, insights, more, ruleName } = detail;
  const image = picture ? images.get(picture) : undefined;
  return (
    <EmailLayout
      locale={locale}
      preview={content.summary}
      footer={
        ruleName
          ? formatI18nTemplate(common.footerRule, { rule: ruleName })
          : common.footer
      }
      {...(links.rules
        ? { footerLink: { href: links.rules, label: common.manageRule } }
        : {})}
    >
      <EmailCard>
        {severity === "info" || insights.length > 0 ? null : (
          <EmailBadge severity={severity}>
            {common.severity[severity]}
          </EmailBadge>
        )}
        <h1 style={textStyles.heading}>{content.title}</h1>
        {lead ? (
          <p style={{ ...textStyles.body, whiteSpace: "pre-line" }}>{lead}</p>
        ) : null}
        {overview.length > 0 ? (
          <>
            <p style={textStyles.sectionTitle}>{report.overview}</p>
            {overview.map((sentence) => (
              <p
                key={sentence}
                style={{ ...textStyles.body, ...emailBreakTextStyle }}
              >
                {sentence}
              </p>
            ))}
          </>
        ) : null}
        {figures.length > 0 ? (
          <EmailMetricGrid>
            {figures.map((figure) => (
              <EmailMetricCard key={figure.label} {...figure} />
            ))}
          </EmailMetricGrid>
        ) : null}
        {note ? (
          <p style={{ ...smallText, margin: "-8px 0 16px" }}>{note}</p>
        ) : null}
        {picture && image ? (
          <EmailPicture picture={picture} src={image} />
        ) : null}
        {conditions.length > 0 ? (
          <>
            <p style={textStyles.sectionTitle}>{common.conditions}</p>
            <EmailTable
              valueWidth="116px"
              rows={conditions.map(({ text, met }) => ({
                label: text,
                value: met ? common.met : common.notMet,
              }))}
            />
          </>
        ) : null}
        {rankings.map((ranking) => (
          <EmailRanking key={ranking.title} {...ranking} />
        ))}
        {insights.map(({ siteId, site, items }) => (
          <React.Fragment key={siteId}>
            {site ? <p style={textStyles.sectionTitle}>{site}</p> : null}
            <table
              role="presentation"
              cellPadding="0"
              cellSpacing="0"
              width="100%"
              style={{
                width: "100%",
                margin: "8px 0 0",
                ...emailTableResetStyle,
              }}
            >
              <tbody>
                {items.map((item) => (
                  <InsightRow
                    key={item.key}
                    item={item}
                    image={item.picture && images.get(item.picture)}
                  />
                ))}
              </tbody>
            </table>
          </React.Fragment>
        ))}
        {more ? (
          <p style={{ ...smallText, margin: "12px 0 0" }}>{more}</p>
        ) : null}
        {links.open ? (
          <EmailButton href={links.open}>{common.open}</EmailButton>
        ) : null}
      </EmailCard>
    </EmailLayout>
  );
}
