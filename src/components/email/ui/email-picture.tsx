import type * as React from "react";

import { CHART_HEIGHT, CHART_WIDTH } from "@/lib/notifications/chart-image";
import type { NotificationPicture } from "@/lib/notifications/detail";

import {
  emailBreakTextStyle,
  emailTableResetStyle,
  emailTheme,
} from "./email-theme";

const caption = {
  color: emailTheme.colors.mutedForeground,
  fontSize: "11px",
  lineHeight: "16px",
} satisfies React.CSSProperties;

/** All words are outside of the image, which not everybody gets to see. */
export function EmailPicture({
  picture,
  src,
}: {
  picture: NotificationPicture;
  src: string;
}) {
  const text = [picture.caption, picture.legend].filter(Boolean).join(" · ");
  return (
    <table
      role="presentation"
      cellPadding="0"
      cellSpacing="0"
      width="100%"
      style={{ width: "100%", margin: "12px 0 0", ...emailTableResetStyle }}
    >
      <tbody>
        <tr>
          <td
            colSpan={2}
            style={{
              ...caption,
              padding: "0 0 8px",
              ...emailBreakTextStyle,
            }}
          >
            {text}
          </td>
        </tr>
        <tr>
          <td colSpan={2} style={{ padding: 0 }}>
            <img
              src={src}
              alt={text}
              width={CHART_WIDTH}
              height={CHART_HEIGHT}
              style={{
                display: "block",
                width: "100%",
                height: "auto",
                border: 0,
              }}
            />
          </td>
        </tr>
        <tr>
          <td style={{ ...caption, padding: "4px 0 0" }}>{picture.from}</td>
          <td style={{ ...caption, padding: "4px 0 0", textAlign: "right" }}>
            {picture.to}
          </td>
        </tr>
      </tbody>
    </table>
  );
}
