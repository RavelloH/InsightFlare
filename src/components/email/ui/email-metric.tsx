import * as React from "react";

import type { NotificationFigure } from "@/lib/notifications/detail";

import {
  emailBreakTextStyle,
  emailDirectionColors,
  emailTableResetStyle,
  emailTheme,
} from "./email-theme";

export function EmailMetricCard({ label, value, change }: NotificationFigure) {
  const cardTableStyle = {
    width: "100%",
    ...emailTableResetStyle,
  } satisfies React.CSSProperties;
  const cardCellStyle = {
    padding: "14px 12px",
    backgroundColor: emailTheme.colors.card,
  } satisfies React.CSSProperties;
  return (
    <table
      role="presentation"
      cellPadding="0"
      cellSpacing="0"
      width="100%"
      style={cardTableStyle}
    >
      <tbody>
        <tr>
          <td style={cardCellStyle}>
            <p
              style={{
                margin: "0 0 6px",
                color: emailTheme.colors.mutedForeground,
                fontSize: "11px",
                fontWeight: "500",
                lineHeight: "16px",
                ...emailBreakTextStyle,
              }}
            >
              {label}
            </p>
            <p
              style={{
                margin: "0",
                color: emailTheme.colors.foreground,
                fontSize: "20px",
                fontWeight: "600",
                lineHeight: "26px",
                ...emailBreakTextStyle,
              }}
            >
              {value}
            </p>
            {change ? (
              <p
                style={{
                  margin: "2px 0 0",
                  color: emailDirectionColors[change.direction],
                  fontSize: "13px",
                  fontWeight: "600",
                  lineHeight: "18px",
                }}
              >
                {change.text}
              </p>
            ) : null}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

export function EmailMetricGrid({ children }: { children: React.ReactNode }) {
  const items = React.Children.toArray(children);
  return (
    <table
      role="presentation"
      cellPadding="0"
      cellSpacing="0"
      width="100%"
      style={{
        width: "100%",
        margin: "16px 0",
        border: `1px solid ${emailTheme.colors.border}`,
        tableLayout: "fixed",
        ...emailTableResetStyle,
      }}
    >
      <tbody>
        <tr>
          {items.map((child, index) => (
            <td
              key={index}
              style={{
                width: `${100 / Math.max(1, items.length)}%`,
                borderLeft:
                  index === 0 ? "0" : `1px solid ${emailTheme.colors.border}`,
                verticalAlign: "top",
              }}
            >
              {child}
            </td>
          ))}
        </tr>
      </tbody>
    </table>
  );
}
