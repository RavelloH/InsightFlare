import type * as React from "react";

import type { NotificationRanking } from "@/lib/notifications/detail";

import {
  createEmailTextStyles,
  emailBreakTextStyle,
  emailNoWrapStyle,
  emailTableResetStyle,
  emailTheme,
} from "./email-theme";

const cell = {
  padding: "8px 0 4px",
  color: emailTheme.colors.foreground,
  fontSize: "12px",
  lineHeight: "18px",
  verticalAlign: "top",
} satisfies React.CSSProperties;

/** The bars are colored cells, so they need no image. */
export function EmailRanking({ title, empty, items }: NotificationRanking) {
  const textStyles = createEmailTextStyles();
  return (
    <>
      <p style={textStyles.sectionTitle}>{title}</p>
      {items.length === 0 ? (
        <p
          style={{
            ...cell,
            margin: 0,
            color: emailTheme.colors.mutedForeground,
          }}
        >
          {empty}
        </p>
      ) : (
        <table
          role="presentation"
          cellPadding="0"
          cellSpacing="0"
          width="100%"
          style={{
            width: "100%",
            margin: "4px 0 0",
            tableLayout: "fixed",
            ...emailTableResetStyle,
          }}
        >
          <tbody>
            {items.map(({ name, value, percent, size }, index) => (
              <tr key={index}>
                <td style={{ ...cell, padding: "8px 12px 4px 0" }}>
                  <div style={emailBreakTextStyle}>{name}</div>
                  <table
                    role="presentation"
                    cellPadding="0"
                    cellSpacing="0"
                    width={`${Math.max(1, Math.round(size * 100))}%`}
                    style={{ margin: "4px 0 0", ...emailTableResetStyle }}
                  >
                    <tbody>
                      <tr>
                        <td
                          style={{
                            height: "4px",
                            padding: 0,
                            backgroundColor: emailTheme.colors.primaryBorder,
                            fontSize: "1px",
                            lineHeight: "4px",
                          }}
                        >
                          {" "}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </td>
                <td
                  style={{
                    ...cell,
                    width: "116px",
                    fontWeight: "500",
                    textAlign: "right",
                    ...emailNoWrapStyle,
                  }}
                >
                  {value}
                  {percent ? (
                    <span style={{ color: emailTheme.colors.mutedForeground }}>
                      {` · ${percent}`}
                    </span>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
